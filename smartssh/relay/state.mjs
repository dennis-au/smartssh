import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { redact } from '../core/redact.mjs'
import { badRequest, error, result } from './response.mjs'

const TTL_MS = 120_000
// A tab that has not been seen for this long is dead. The app beats every <= 5 s
// (app/heartbeat.mjs), so 60 s of silence is a dozen missed beats, not a slow moment.
const STALE_AFTER_MS = 60_000
// How often the relay looks for dead tabs even when no request arrives.
const SWEEP_INTERVAL_MS = 30_000
// Bounded memory of pruned ids, so a proposal that arrives after the tab was pruned can still be
// answered with a real 404 + hint instead of being stored for an id the app will never poll again.
const PRUNED_MEMORY = 64
const MAX_LINES = 200
const MAX_BYTES = 262144
const MAX_PENDING_REQUESTS = 8
// v3 retention budget. Deliberately far below MAX_BYTES: a retained window is a read surface,
// not a transport buffer.
const RETENTION_MAX_BYTES = 32768
const AUDIT_LIMIT = 100
const PROMPT_SAMPLE = /^[>$#%❯λ»→][ \t]{0,7}$/u
const SEVERITIES = new Set(['none', 'suspicious', 'deception'])
const RISKS = new Set(['read', 'write', 'danger'])
const dead = () => error(410, 'proposal_dead', { attempts_left: 0 })
const stale = () => error(409, 'stale_approval')
const nonempty = value => typeof value === 'string' && value.trim().length > 0

// One JSON line per pruned tab. Never carries a token, never the terminal text — only the tab id,
// why it went and how old it was.
const writeLog = line => {
  try {
    process.stderr.write(`${line}\n`)
  } catch {
    // Logging must never take the relay down.
  }
}

// Keep at most `maxLines` trailing lines and at most `maxBytes` UTF-8 bytes. Whole lines are
// dropped from the front; a single line larger than the whole budget keeps its tail, cut at a
// UTF-8 character boundary so the stored bytes are always valid text.
export function retentionWindow (text, { maxLines = MAX_LINES, maxBytes = RETENTION_MAX_BYTES } = {}) {
  let lines = String(text).split('\n')
  if (lines.length > maxLines) lines = lines.slice(-maxLines)
  const fits = candidate => Buffer.byteLength(candidate.join('\n'), 'utf8') <= maxBytes
  let droppedLines = 0
  while (lines.length > 1 && !fits(lines)) {
    lines.shift()
    droppedLines++
  }
  if (!fits(lines)) {
    const chars = Array.from(lines[0])
    let bytes = 0
    let start = chars.length
    while (start > 0) {
      const size = Buffer.byteLength(chars[start - 1], 'utf8')
      if (bytes + size > maxBytes) break
      bytes += size
      start--
    }
    lines = [chars.slice(start).join('')]
  }
  const retained = lines.join('\n')
  return { text: retained, droppedLines, bytes: Buffer.byteLength(retained, 'utf8') }
}

export function createStore ({
  now = Date.now, textRetention = process.env.RELAY_TEXT_RETENTION !== '0',
  staleAfterMs = STALE_AFTER_MS, sweepMs = SWEEP_INTERVAL_MS, log = writeLog, sweep = true,
  setTimer = (handler, ms) => setTimeout(handler, ms), clearTimer = handle => clearTimeout(handle),
} = {}) {
  const proposals = new Map()
  const contexts = new Map()
  // v3: retained terminal text lives here and nowhere else. Key = tab_id. No route serializes
  // this map, no other map holds a copy, and nothing is written to disk.
  const contextText = new Map()
  const textAudit = []
  const executions = new Map()
  const promptLedger = new Map()
  const requests = new Map()
  const tabs = new Map()
  // Bounded graveyard: tab id -> the line that was logged when it was pruned. It is what lets a
  // late proposal answer "that tab is gone" instead of falling into the never-seen branch.
  const prunedTabs = new Map()
  // Sample without replacement. Expiring a proposal never releases its code.
  const codes = Array.from({ length: 10_000 }, (_, i) => i)

  /**
   * Forget one tab and everything only that tab could still consume.
   *
   * The ledger entry is the routing key, so it goes first; the prompt history, any retained text
   * window and the tab's undelivered context requests follow, because none of them can ever be
   * read again by an app instance that is gone. `contexts` (counters) is deliberately kept: it is
   * metadata about a window that was pushed, not a route to the tab.
   */
  function pruneTab (tab, at, reason) {
    const entry = { tab_id: tab.tab_id, reason, age_ms: Math.max(0, at - tab.last_seen),
      last_seen: tab.last_seen, pruned_at: at }
    tabs.delete(tab.tab_id)
    promptLedger.delete(tab.tab_id)
    contextText.delete(tab.tab_id)
    for (const [id, request] of requests) {
      if (request.tab_id === tab.tab_id && !request.delivered) requests.delete(id)
    }
    prunedTabs.delete(tab.tab_id)
    prunedTabs.set(tab.tab_id, entry)
    if (prunedTabs.size > PRUNED_MEMORY) prunedTabs.delete(prunedTabs.keys().next().value)
    // `age_ms` is the answer to "how long after its last evidence of life did it go".
    log(JSON.stringify({ evt: 'relay.tab.pruned', ...entry }))
    return entry
  }

  /**
   * Drop every tab whose last beat is older than `staleAfterMs`. Returns the pruned entries (one
   * structured log line each). Safe to call at any time: it only reads `tabs`, `promptLedger`,
   * `contextText` and `requests`.
   */
  function sweepStale () {
    const at = now()
    const pruned = []
    for (const tab of [...tabs.values()]) {
      if (at - tab.last_seen > staleAfterMs) pruned.push(pruneTab(tab, at, 'stale'))
    }
    return pruned
  }

  let sweepTimer = null
  let sweepStopped = false
  function scheduleSweep () {
    if (sweepStopped || sweepTimer !== null || !(sweepMs > 0)) return
    sweepTimer = setTimer(() => {
      sweepTimer = null
      try {
        sweepStale()
      } catch {
        // A sweep must never kill the relay.
      }
      scheduleSweep()
    }, sweepMs)
    // Never hold the process open for the sweep (a test that only imports the store must exit).
    if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref()
  }
  function stopSweep () {
    sweepStopped = true
    if (sweepTimer !== null) {
      clearTimer(sweepTimer)
      sweepTimer = null
    }
  }

  /**
   * Who should receive something addressed to `tab_id`?
   *
   * `online`     the tab beat within `staleAfterMs` (the caller's session is kept as sent).
   * `retargeted` the id is in the graveyard and exactly one tab is online: the only honest
   *              destination, reported in the response with a hint. Without this a proposal for a
   *              dead tab sat in the store for ever and the app's bar never appeared.
   * `offline`    a 404 + hint: a pruned id with no tab online, an unknown id while tabs are online,
   *              or a pruned id with more than one candidate (an ambiguous retarget is not safe).
   * `unknown`    an id the relay has never seen while its ledger is empty: the app may still be
   *              registering, so the legacy "store it" behaviour is kept.
   */
  function resolveTarget (tab_id, kind) {
    // Prune before deciding: a tab whose last beat is older than `staleAfterMs` must not be
    // addressable, and the prune itself is the "clean the stale entries first" half of the contract.
    sweepStale()
    if (tabs.has(tab_id)) return { tab_id }
    const online = [...tabs.values()].sort((a, b) => b.last_seen - a.last_seen)
    const gone = prunedTabs.get(tab_id)
    if (gone && online.length === 1) {
      const live = online[0]
      return {
        tab_id: live.tab_id,
        session_id: live.session_id,
        retargeted_from: tab_id,
        hint: `tab ${tab_id} is offline (pruned as stale ${Math.round(gone.age_ms / 1000)} s after its ` +
          `last heartbeat); the ${kind} was addressed to the only online tab ${live.tab_id} instead. ` +
          'Call GET /v1/tabs for the current tab id.',
      }
    }
    if (online.length > 0 || gone) {
      const reason = gone
        ? `tab ${tab_id} is offline (pruned as stale ${Math.round(gone.age_ms / 1000)} s after its last heartbeat)`
        : `tab ${tab_id} is not registered with the relay`
      const where = online.length > 0
        ? `online tabs: ${online.map(tab => tab.tab_id).join(', ')}`
        : 'no tab is online'
      return { error: error(404, 'tab_offline', { tab_id, online_tabs: online.map(tab => tab.tab_id),
        hint: `${reason} and ${where}; the ${kind} was NOT queued. Call GET /v1/tabs and address an ` +
          'online tab (a tab that stops beating for 60 s is dropped).' }) }
    }
    return { tab_id, unknown: true }
  }

  function activeProposal (id, at) {
    const proposal = proposals.get(id)
    if (proposal && at <= proposal.expires_at && proposal.attempts_left > 0) return proposal
  }

  function promptFor (tab_id) {
    const entry = promptLedger.get(tab_id)
    return entry ? { token: entry.token, trusted: entry.agreements >= 2, samples: entry.agreements } : null
  }

  // Overwrite the buffer *and* drop the property: a later serializer cannot reach the bytes.
  function burnText (entry) {
    entry.text = ''
    delete entry.text
  }

  function expireEntry (entry, at) {
    if (entry?.state === 'available' && at > entry.expires_at) {
      entry.state = 'expired'
      entry.expired_at = at
      burnText(entry)
    }
    return entry
  }

  function textStateFor (tab_id) {
    const entry = contextText.get(tab_id)
    return entry ? expireEntry(entry, now()).state : 'none'
  }

  function audit (record) {
    textAudit.push(record)
    if (textAudit.length > AUDIT_LIMIT) textAudit.shift()
  }

  // A request authorises exactly one push: live, same tab, asked for text, not yet consumed.
  function liveRequest (request_id, tab_id, at) {
    if (!nonempty(request_id)) return null
    const request = requests.get(request_id)
    if (!request || request.tab_id !== tab_id || request.consumed) return null
    if (!request.want_text || at > request.created_at + TTL_MS) return null
    return request
  }

  // The relay sweeps on its own clock; a store can also be driven by hand with sweepStale().
  if (sweep) scheduleSweep()

  return {
    proposals,
    contexts,
    contextText,
    textAudit,
    get textRetention () { return textRetention },
    promptLedger,
    promptFor,
    tabs,
    prunedTabs,
    sweepStale,
    stopSweep,
    get staleAfterMs () { return staleAfterMs },
    get dispatchCount () { return executions.size },

    registerTab ({ tab_id, session_id, host }) {
      if (![tab_id, session_id, host].every(nonempty) || host.length > 200) return badRequest()
      const last_seen = now()
      const first_seen = tabs.get(tab_id)?.first_seen ?? last_seen
      tabs.set(tab_id, { tab_id, session_id, host, first_seen, last_seen })
      return result(200, { tab_id })
    },

    /**
     * A liveness tick (contract v60, UAT F1).
     *
     * This route exists because `last_seen` used to move only when the tab pushed output: an idle
     * tab at a prompt and a dead app looked the same to Hermes. A beat is evidence of life and
     * nothing else — it moves `last_seen` and a beat counter, and it may NOT touch `contexts` or
     * `contextText`, so `line_count` cannot drift and a `range` cannot be reset by a heartbeat.
     *
     * An unknown tab answers `404 not_found`: after a relay restart the store is empty, and that
     * 404 is exactly the app's cue to register again (the I1 repair).
     */
    heartbeatTab ({ tab_id, session_id, line_count, at } = {}) {
      if (!nonempty(tab_id)) return badRequest()
      if (session_id !== undefined && typeof session_id !== 'string') return badRequest()
      if (line_count !== undefined && (!Number.isSafeInteger(line_count) || line_count < 0)) return badRequest()
      if (at !== undefined && typeof at !== 'string' && !Number.isSafeInteger(at)) return badRequest()
      const tab = tabs.get(tab_id)
      if (!tab) return error(404, 'not_found')
      if (session_id !== undefined && session_id !== tab.session_id) return error(409, 'session_mismatch')
      const beatAt = now()
      tab.last_seen = beatAt
      tab.heartbeat_count = (tab.heartbeat_count ?? 0) + 1
      // Deliberately NOT stored: a heartbeat's `line_count` is informational. The counters in
      // `contexts` are the push contract's and only a push may move them.
      return result(200, { tab_id, last_seen: beatAt, heartbeat_count: tab.heartbeat_count })
    },


    listTabs () {
      // A stale tab is not an answer to "which tabs can I address": prune first, so a caller who
      // lists tabs and then proposes can never be handed an id that is already dead.
      sweepStale()
      const entries = [...tabs.values()].sort((a, b) => b.last_seen - a.last_seen).map(tab => {
        const entry = promptLedger.get(tab.tab_id)
        const prompt = entry ? { trusted: entry.agreements >= 2, samples: entry.agreements } : null
        return { ...tab, prompt }
      })
      return result(200, { tabs: entries })
    },

    createContextRequest ({ tab_id, session_id, want_text }) {
      // `tab_id` identifies the request: it is the key the inbox and the push both use. `session_id`
      // is recorded when the caller knows it but is NOT required — requiring it answered
      // `400 bad_request` to the `{tab_id, want_text}` body the contract documents, so the
      // "ask the tab to push a fresh window" route was unusable in practice (t_be4c2c0d).
      if (!nonempty(tab_id)) return badRequest()
      if (session_id !== undefined && typeof session_id !== 'string') return badRequest()
      if (want_text !== undefined && typeof want_text !== 'boolean') return badRequest()
      // Prune first, then decide where the request can actually go. A request stored for a tab that
      // stopped beating is a request nobody will ever collect.
      const target = resolveTarget(tab_id, 'context request')
      if (target.error) return target.error
      const targetTab = target.tab_id
      const targetSession = target.session_id ?? session_id
      const redirect = target.retargeted_from
        ? { tab_id: targetTab, retargeted_from: target.retargeted_from, hint: target.hint }
        : {}
      const request_id = randomUUID()
      const created_at = now()
      const pending = []
      for (const request of requests.values()) {
        if (request.tab_id === targetTab && !request.delivered) pending.push(request.request_id)
      }
      if (pending.length >= MAX_PENDING_REQUESTS) requests.delete(pending[0])
      const concatText = want_text === true
      requests.set(request_id, { request_id, tab_id: targetTab, session_id: targetSession, created_at,
        delivered: false, want_text: concatText, consumed: false })
      return result(200, { request_id, expires_at: created_at + TTL_MS,
        ...(textRetention ? { want_text: concatText } : {}), ...redirect })
    },

    inbox (tab_id) {
      if (!nonempty(tab_id)) return badRequest()
      const items = []
      for (const request of requests.values()) {
        if (request.tab_id !== tab_id || request.delivered) continue
        request.delivered = true
        // The app must ask the human before it may push text, so the ask carries the flag.
        // Absence means "no text asked for": a counters-only request keeps the v2 item shape.
        items.push({ kind: 'context_request', request_id: request.request_id,
          ...(textRetention && request.want_text ? { want_text: true } : {}) })
      }
      for (const proposal of proposals.values()) {
        if (proposal.tab_id !== tab_id || proposal.status !== 'proposed' || proposal.deliveredToApp) continue
        proposal.deliveredToApp = true
        const { proposal_id, command, risk, why, confirm_expected } = proposal
        items.push({ kind: 'proposal', proposal_id, command, risk, why,
          ...(confirm_expected === undefined ? {} : { confirm_expected }) })
      }
      return result(200, { tab_id, prompt: promptFor(tab_id), items })
    },

    pushContext ({ tab_id, session_id, text, line_count, range, truncated_lines,
      redacted_segments, masks, severity, prompt_sample, retain_text, request_id, declined, enabledRules }) {
      if (prompt_sample !== undefined && (typeof prompt_sample !== 'string' || !PROMPT_SAMPLE.test(prompt_sample))) {
        return badRequest()
      }
      if (typeof text !== 'string') return badRequest()
      if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return error(413, 'truncation_refused')
      const { fromLine, toLine, at } = range ?? {}
      if (!nonempty(tab_id) || !nonempty(session_id) || !SEVERITIES.has(severity) ||
          line_count !== text.split('\n').length || !Number.isSafeInteger(fromLine) || fromLine < 1 ||
          !Number.isSafeInteger(toLine) || toLine - fromLine + 1 !== line_count ||
          !Number.isSafeInteger(truncated_lines) || truncated_lines < 0 ||
          !Array.isArray(masks) || redacted_segments !== masks.length) return badRequest()

      // v3 retention is opt-in per push and needs the whole consent chain before anything is kept.
      if (retain_text !== undefined && typeof retain_text !== 'boolean') return badRequest()
      if (declined !== undefined && typeof declined !== 'boolean') return badRequest()
      if (request_id !== undefined && typeof request_id !== 'string') return badRequest()
      const wantRetention = retain_text === true
      const wantDecline = declined === true
      if (wantRetention && enabledRules !== undefined) return error(400, 'retention_requires_default_rules')

      const server_dropped_lines = Math.max(0, line_count - MAX_LINES)
      const kept = {
        line_count: line_count - server_dropped_lines,
        truncated_lines: truncated_lines + server_dropped_lines,
        redacted_segments, severity, range: { fromLine: fromLine + server_dropped_lines, toLine },
      }
      if (!Number.isSafeInteger(kept.truncated_lines)) return badRequest()
      assert.equal(kept.range.toLine - kept.range.fromLine + 1, kept.line_count)
      if (at !== undefined && typeof at !== 'string' && !Number.isSafeInteger(at)) return badRequest()

      // Kill switch: no retention path exists, so a retention push is refused rather than
      // silently downgraded, and a plain push answers exactly as contract v2 did.
      if (wantRetention && !textRetention) return error(409, 'retain_not_requested')

      const storedAt = now()
      let authorized
      if (textRetention && (wantRetention || wantDecline)) {
        authorized = liveRequest(request_id, tab_id, storedAt)
        if (!authorized) return error(409, 'retain_not_requested')
      }

      const warnings = []
      if (server_dropped_lines) warnings.push({ code: 'server_truncated', dropped_lines: server_dropped_lines })
      if (severity !== 'none') warnings.push({ code: 'severity_recorded' })
      contexts.set(tab_id, { tab_id, session_id, ...kept, at: at ?? new Date(now()).toISOString() })
      // Consent covered the window in the previous push, not this one: a new push drops it.
      contextText.delete(tab_id)

      let retained
      if (authorized) {
        authorized.consumed = true
        authorized.consumed_at = storedAt
        const base = { tab_id, request_id: authorized.request_id, bytes: 0, masks: redacted_segments,
          outcome: 'declined', at: storedAt }
        if (wantDecline) {
          contextText.set(tab_id, { tab_id, session_id, state: 'declined', request_id: authorized.request_id,
            masks: redacted_segments, bytes: 0, at: storedAt, expires_at: storedAt + TTL_MS })
          audit(base)
          retained = { text: false, reason: 'declined' }
        } else {
          // Never trust the client's own redaction: run the relay's copy of the redactor again and
          // refuse to keep anything when it still finds a secret (fail closed, push still succeeds).
          let second
          try {
            second = redact(text)
          } catch {
            second = null
          }
          if (!second || second.masks.length > 0) {
            audit({ ...base, masks: redacted_segments + (second?.masks.length ?? 0), outcome: 'redaction_failed' })
            retained = { text: false, reason: 'redaction_failed' }
          } else {
            const window = retentionWindow(text)
            contextText.set(tab_id, { tab_id, session_id, text: window.text, bytes: window.bytes,
              masks: redacted_segments, state: 'available', request_id: authorized.request_id,
              at: storedAt, expires_at: storedAt + TTL_MS, truncated_lines: window.droppedLines })
            audit({ ...base, bytes: window.bytes, outcome: 'retained' })
            retained = { text: true, text_truncated_lines: window.droppedLines }
          }
        }
      }

      if (prompt_sample !== undefined) {
        const entry = promptLedger.get(tab_id)
        const agreements = entry?.token === prompt_sample ? Math.min(3, entry.agreements + 1) : 1
        promptLedger.set(tab_id, { token: prompt_sample, agreements })
      }
      const prompt = promptFor(tab_id)
      return result(200, { session_id, received: { ...kept, server_dropped_lines }, warnings,
        ...(prompt ? { prompt } : {}), ...(retained ? { retained } : {}) })
    },

    getContext (id) {
      const stored = contexts.get(id)
      if (!stored) return error(404, 'not_found')
      // Kill switch: byte-identical to contract v2, no text_state field at all.
      if (!textRetention) return result(200, stored)
      return result(200, { ...stored, text_state: textStateFor(id) })
    },

    // The only route that may carry text. Every refusal before 'available' is a 404 with no
    // detail, so a caller cannot tell a missing tab from a wrong session from no consent.
    readContextText (id, { session_id } = {}) {
      const stored = contexts.get(id)
      if (!stored) return error(404, 'not_found')
      if (!textRetention) return result(200, stored)
      if (!nonempty(session_id) || stored.session_id !== session_id) return error(404, 'not_found')
      const entry = expireEntry(contextText.get(id), now())
      if (!entry) return error(404, 'not_found')
      if (entry.state === 'declined') return error(409, 'context_text_declined')
      if (entry.state === 'expired') return error(410, 'context_text_expired')
      if (entry.state === 'burned') return error(410, 'context_text_burned')
      const burned_at = now()
      const body = { ...stored, terminal_text: entry.text, text_state: 'delivered', burned_at }
      entry.state = 'burned'
      entry.burned_at = burned_at
      burnText(entry)
      return result(200, body)
    },

    createProposal ({ tab_id, session_id, risk, command, why = '' }) {
      if (!RISKS.has(risk) || ![tab_id, session_id, command].every(nonempty) || command.length > 4096) return badRequest()
      if (typeof why !== 'string') return badRequest()
      const trimmedWhy = why.trim()
      if (trimmedWhy.length > 280) return badRequest()
      // Prune first, then decide the destination. A proposal for a tab that stopped beating is the
      // exact failure this route used to have: stored 200, delivered never, bar never appears.
      const target = resolveTarget(tab_id, 'proposal')
      if (target.error) return target.error
      const targetTab = target.tab_id
      const targetSession = target.session_id ?? session_id
      const redirect = target.retargeted_from
        ? { tab_id: targetTab, session_id: targetSession, retargeted_from: target.retargeted_from, hint: target.hint }
        : {}
      const confirmation = {}
      if (risk === 'danger') {
        if (!codes.length) return error(503, 'internal_error')
        const index = randomInt(codes.length)
        confirmation.confirm_expected = String(codes[index]).padStart(4, '0')
        codes[index] = codes[codes.length - 1]
        codes.pop()
      }
      const proposal_id = randomUUID()
      const expires_at = now() + TTL_MS
      proposals.set(proposal_id, { proposal_id, tab_id: targetTab, session_id: targetSession, command, risk,
        why: trimmedWhy, ...confirmation, status: 'proposed', attempts_left: 3, expires_at, rejection_reason: null })
      return result(200, { proposal_id, risk, ...confirmation, expires_at, ...redirect })
    },

    reject (id, { reason, ts }) {
      const at = now()
      const p = activeProposal(id, at)
      if (!p) return dead()
      if (p.status === 'executing' || p.status === 'done') return error(410, 'proposal_done')
      if (p.status !== 'rejected') {
        if (!nonempty(reason) || (ts !== undefined && !Number.isSafeInteger(ts))) return badRequest()
        p.status = 'rejected'
        p.rejection_reason = reason
        p.rejected_at = ts ?? at
      }
      return result(200, { proposal_id: id, status: p.status, reason: p.rejection_reason,
        rejected_at: p.rejected_at, attempts_left: p.attempts_left })
    },

    dispatch ({ proposal_id, command_id, tab_id, session_id, confirm }, key) {
      if (!nonempty(key)) return error(400, 'missing_idempotency_key')
      const at = now()
      const p = activeProposal(proposal_id, at)
      if (!p) return dead()
      // `Idempotency-Key` and `command_id` are independent identifiers: the header is required,
// but the contract never says the two values must be equal.
if (!nonempty(command_id) || p.tab_id !== tab_id || p.session_id !== session_id) return badRequest()
      if (p.status === 'rejected') return stale()
      const previous = executions.get(key)
      if (previous) {
        if (previous.proposal_id !== proposal_id) return stale()
        return { ...result(200, { status: 'executing', command_id, replay: true }), headers: { 'Idempotent-Replay': 'true' } }
      }
      if (p.status !== 'proposed') return stale()
      if (p.risk === 'danger' && (typeof confirm !== 'string' || confirm.replaceAll(' ', '') !== p.confirm_expected)) {
        return error(422, 'confirm_mismatch', { attempts_left: --p.attempts_left })
      }
      const body = { status: 'executing', command_id, proposal_id, started_at: at }
      executions.set(key, body)
      p.status = 'executing'
      return result(200, body)
    },

    getProposal (id) {
      const p = activeProposal(id, now())
      if (!p) return dead()
      const { proposal_id, status, rejection_reason, attempts_left, expires_at } = p
      return result(200, { proposal_id, status, rejection_reason, attempts_left, expires_at,
        ...(status === 'rejected' ? { rejected_at: p.rejected_at } : {}) })
    },
  }
}
