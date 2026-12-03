// contract: v59
// relayClient.mjs — the HERMES-side HTTP client for relay v2/v3 (smartssh/relay/server.mjs).
//
// This is the half the bot calls: list tabs, read what the relay actually keeps, propose a command,
// poll / reject a proposal, dispatch an approved one. It is deliberately a *client*: the relay
// records and the app executes, so nothing here can run a shell.
//
// Rules this file enforces (each one has a test):
//  * HTTP only. The token travels in the Authorization header and nowhere else — not in a URL, not
//    in a log line, not in an error message, not in a returned object (`describe()` says only
//    `token_present`).
//  * A missing/empty token fails BEFORE the first request, with a readable code, instead of
//    sending an anonymous request that the relay answers with 401 anyway.
//  * Every failure is a typed `RelayError` with a `code` and a human sentence, so a tool wrapper
//    can hand the model something readable and never crash.
//  * `createProposal()` refuses to invent a risk tier. `read` / `write` / `danger` decide whether
//    the app auto-runs, waits for Enter, or demands a four-digit code — a default would silently
//    pick a safety level on the user's behalf.
//  * `getContext()` defaults to `terminal_text: null` with a reason. The v2 relay is a metadata
//    ledger (smartssh/relay-contract.md, "Retention and privacy"): it stores counts and drops the
//    text, so a client must never let a caller believe counters are content.
//  * Terminal text exists only on the contract v3 opt-in path: `includeText: true` asks for the
//    consent-gated, read-once window at `GET /v1/tabs/:id/context?include=text&session_id=…`. The
//    text that comes back is untrusted data (a remote host controls it), it leaves the machine, and
//    every delivery carries the fixed `RETENTION_NOTICE` so the caller cannot pretend it did not.
//  * Degrading is honest: a relay with no v3 route (404, or contract v2 ignoring `include`) answers
//    `terminal_text: null` + `terminal_text_unavailable` — never a throw and never invented text.
import { describe as describeProfile } from './profiles.mjs'

export const DEFAULT_TIMEOUT_MS = 5000
export const RELAY_TTL_MS = 120_000

/** Why the DEFAULT `getContext()` never hands back terminal text. */
export const CONTEXT_TEXT_UNAVAILABLE =
  'relay context keeps counters only on the default read ' +
  '(line_count/truncated_lines/redacted_segments/severity/range) and does not return the window ' +
  'text here; terminal text exists only behind include_text with a human consent (contract v3, ' +
  'read-once) (smartssh/relay-contract.md#v3-context-text-retention-consent-gated-read-once)'

/** Why an `include=text` read still came back without text (no v3 route / no consent / no window). */
export const CONTEXT_TEXT_INCLUDE_UNSUPPORTED =
  'the relay delivered no terminal text for this include=text read: it may have no v3 include=text ' +
  'route (contract v2), no consented retained window for this tab, a session_id that did not match, ' +
  'or text retention switched off (RELAY_TEXT_RETENTION=0). Nothing was returned — do not read this ' +
  'as an empty terminal, and do not retry: read-once means only a fresh consent can deliver again.'

/** Fixed sentence every delivered window carries: the text has left the machine. */
export const RETENTION_NOTICE =
  '呢段內容會離開本機去到模型供應商，並留在 bot 對話記錄；redaction 只遮已知格式，可能仍有殘留。'

export class RelayError extends Error {
  constructor (code, message, fields = {}) {
    super(message)
    this.name = 'RelayError'
    this.code = code
    Object.assign(this, fields)
  }
}

const RISKS = new Set(['read', 'write', 'danger'])
const nonempty = value => typeof value === 'string' && value.trim().length > 0

function require (value, code, message) {
  if (!nonempty(value)) throw new RelayError(code, message)
  return value.trim()
}

/** Map a relay error envelope onto one readable code. Never quotes the token. */
function relayFailure (profile, status, body, path) {
  const relayCode = typeof body?.error === 'string' ? body.error : ''
  const fields = { status, relayCode, path }
  for (const key of ['attempts_left', 'dropped_lines', 'tab_id', 'online_tabs', 'hint']) {
    if (body?.[key] !== undefined) fields[key] = body[key]
  }
  if (status === 401 || relayCode === 'token_invalid') {
    return new RelayError('relay_token_rejected',
      `the relay rejected the bearer token for profile ${JSON.stringify(profile)} (401 token_invalid); ` +
      'check that the 0600 token file holds the same token the relay was started with.', fields)
  }
  const known = {
    not_found: ['relay_not_found',
      'the relay has no record for that id (404 not_found); relay state lives in memory, so a relay ' +
      'restart forgets every tab and proposal.'],
    tab_offline: ['tab_offline',
      'the target tab is not online (404 tab_offline): it stopped beating for more than 60 s and the ' +
      'relay dropped it, or the id was never registered. Nothing was queued. Call listTabs() and ' +
      'address a tab that is listed; the relay includes a hint and the online tab ids in the error.'],
    proposal_dead: ['proposal_expired',
      'the proposal is no longer active (410 proposal_dead): it expired after 120 s, ran out of ' +
      'confirmation attempts, or was already dispatched.'],
    proposal_done: ['proposal_done',
      'the proposal was already dispatched (410 proposal_done); it cannot be rejected any more.'],
    stale_approval: ['stale_approval',
      'the approval is no longer valid for this dispatch (409 stale_approval): the proposal was ' +
      'rejected, expired, or dispatched under a different Idempotency-Key.'],
    confirm_mismatch: ['confirm_mismatch',
      'the confirmation code did not match (422 confirm_mismatch).'],
    missing_idempotency_key: ['missing_idempotency_key',
      'the relay requires an Idempotency-Key header (400 missing_idempotency_key).'],
    bad_request: ['relay_bad_request', 'the relay rejected the request body (400 bad_request).'],
    truncation_refused: ['truncation_refused',
      'the context window exceeds the relay byte cap (413 truncation_refused).'],
    internal_error: ['relay_internal_error',
      'the relay could not complete the request (internal_error); check the relay log.'],
    // Contract v3 text retention: each refusal keeps its own code — a caller must be able to tell
    // "already read" from "expired" from "the human said no" from "retention was never requested".
    context_text_burned: ['context_text_burned',
      'the retained terminal window was already read once and is burned (410 context_text_burned); ' +
      'read-once means a fresh human consent is needed for another window.'],
    context_text_expired: ['context_text_expired',
      'the retained terminal window expired 120 s after it was stored (410 context_text_expired); ' +
      'ask the human for a fresh window.'],
    context_text_declined: ['context_text_declined',
      'the human declined to share the terminal window (409 context_text_declined); no text was kept ' +
      'and that request cannot be reused.'],
    retain_not_requested: ['retain_not_requested',
      'the relay refused to keep text because no consenting context request authorised this push ' +
      '(409 retain_not_requested); retention is opt-in per request and per push.'],
  }
  if (known[relayCode]) return new RelayError(known[relayCode][0], known[relayCode][1], fields)
  const byStatus = {
    400: ['relay_bad_request', 'the relay rejected the request (400).'],
    404: ['relay_not_found', 'the relay has no such route (404).'],
    409: ['stale_approval', 'the relay refused the dispatch as stale (409).'],
    410: ['proposal_expired', 'the proposal is gone (410).'],
    503: ['relay_unavailable', 'the relay is temporarily unavailable (503).'],
  }
  const [code, message] = byStatus[status] ?? ['relay_internal_error',
    `the relay answered HTTP ${status}, which this client does not model; check the relay log.`]
  return new RelayError(code, message, fields)
}

/**
 * @param {object} options
 * @param {string} options.relayUrl  e.g. http://127.0.0.1:8787 (trailing slash tolerated)
 * @param {string} options.token     relay bearer token; never logged, never returned
 * @param {string} [options.profile] profile name, used only to make error sentences specific
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs] per-request timeout; 0 disables it
 */
export function createRelayClient ({ relayUrl, token, profile = '', fetchImpl, timeoutMs } = {}) {
  const origin = nonempty(relayUrl) ? String(relayUrl).trim().replace(/\/+$/, '') : ''
  if (!origin) throw new RelayError('relay_url_missing', 'relayUrl is required (http://127.0.0.1:8787).')
  const bearer = typeof token === 'string' ? token : ''
  if (!nonempty(bearer)) {
    throw new RelayError('token_missing',
      `no relay token for profile ${JSON.stringify(profile)}: write the token to the profile's 0600 ` +
      'token file (see smartssh/hermes/README.md); this client will not send an anonymous request.')
  }
  if (/[^\x21-\x7e]/.test(bearer)) {
    throw new RelayError('token_malformed', 'the relay token contains whitespace or non-printable characters.')
  }
  const doFetch = fetchImpl ?? globalThis.fetch?.bind(globalThis)
  const timeout = timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Math.max(0, Number(timeoutMs) || 0)

  async function send (method, path, { body, headers = {} } = {}) {
    if (typeof doFetch !== 'function') throw new RelayError('relay_unreachable', 'no fetch implementation is available.')
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let timer = null
    if (controller && timeout > 0) {
      timer = setTimeout(() => controller.abort(), timeout)
      if (typeof timer.unref === 'function') timer.unref()
    }
    let response
    let text
    try {
      response = await doFetch(origin + path, {
        method,
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller?.signal,
      })
      text = await response.text()
    } catch (cause) {
      const aborted = cause?.name === 'AbortError' || controller?.signal?.aborted === true
      throw aborted
        ? new RelayError('relay_timeout',
          `the relay at ${origin} did not answer within ${timeout} ms (profile ` +
          `${JSON.stringify(profile)}); the relay or the app it serves may be down.`)
        : new RelayError('relay_unreachable',
          `could not reach the relay at ${origin} for profile ${JSON.stringify(profile)}; is ` +
          '`node smartssh/hermes/serveRelay.mjs --port 8787 --token-file …` running?')
    } finally {
      if (timer) clearTimeout(timer)
    }
    let parsed = null
    try {
      const candidate = JSON.parse(text)
      if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) parsed = candidate
    } catch {
      // A non-JSON body is reported through the status-based mapping below.
    }
    if (!response.ok) throw relayFailure(profile, response.status, parsed, path)
    if (parsed === null) {
      throw new RelayError('relay_bad_response', `the relay answered ${path} with a non-JSON body (HTTP ${response.status}).`,
        { status: response.status, path })
    }
    return { body: parsed, headers: response.headers }
  }

  /** GET /v1/tabs -> {tabs: [{tab_id, session_id, host, first_seen, last_seen, prompt}]} */
  async function listTabs () {
    const { body } = await send('GET', '/v1/tabs')
    const tabs = Array.isArray(body.tabs) ? body.tabs : []
    return { tabs, count: tabs.length }
  }

  /** Session id the relay registered for a tab; proposals must carry it. */
  async function sessionFor (tabId) {
    const { tabs } = await listTabs()
    const found = tabs.find(tab => tab.tab_id === tabId)
    if (!found) {
      throw new RelayError('tab_not_registered',
        `no tab ${JSON.stringify(tabId)} is registered with the relay for profile ` +
        `${JSON.stringify(profile)}; call listTabs() and use one of its tab_id values (the relay keeps ` +
        'tabs in memory, so they disappear when the relay restarts).')
    }
    return found.session_id
  }

  /** include=text must carry the stored session_id; say so plainly when there is none. */
  async function textSession (tabId) {
    const session = await sessionFor(tabId)
    if (!nonempty(session)) {
      throw new RelayError('session_id_missing',
        `include=text needs the session_id the relay stored for tab ${JSON.stringify(tabId)} and the ` +
        'relay returned none; pass session_id explicitly (listTabs() shows the value). The relay ' +
        'refuses a text read without it, so no text was requested.')
    }
    return session.trim()
  }

  /**
   * GET /v1/tabs/:id/context -> stored metadata for the last push.
   *
   * Default (includeText false) is contract v2: counters plus an explicit statement that the text
   * is not available. includeText true asks the v3 route for the consent-gated, read-once window;
   * a relay without that route still answers `terminal_text: null` + a reason, never a throw.
   */
  async function getContext (tabId, { includeText = false, sessionId } = {}) {
    const id = require(tabId, 'tab_id_missing', 'tabId is required.')
    if (includeText !== true) {
      const { body } = await send('GET', `/v1/tabs/${encodeURIComponent(id)}/context`)
      return { ...body, terminal_text: null, terminal_text_unavailable: CONTEXT_TEXT_UNAVAILABLE }
    }
    const session = nonempty(sessionId) ? sessionId.trim() : await textSession(id)
    const path = `/v1/tabs/${encodeURIComponent(id)}/context?include=text&session_id=` +
      encodeURIComponent(session)
    let body
    try {
      ({ body } = await send('GET', path))
    } catch (error) {
      // A contract v2 relay has no v3 route (404) and an untouched tab has no window either: both
      // are "no text for you", not a client failure. Report the absence, do not throw.
      if (error instanceof RelayError && error.code === 'relay_not_found') {
        return { tab_id: id, terminal_text: null, terminal_text_unavailable: CONTEXT_TEXT_INCLUDE_UNSUPPORTED }
      }
      throw error
    }
    if (typeof body.terminal_text !== 'string') {
      // A v2 relay ignores `include=text` and answers counters only; the kill switch does the same.
      // Never invent text and never drop the counters we did get.
      return { ...body, terminal_text: null, terminal_text_unavailable: CONTEXT_TEXT_INCLUDE_UNSUPPORTED }
    }
    return {
      ...body,
      terminal_text: body.terminal_text,
      text_state: typeof body.text_state === 'string' ? body.text_state : 'delivered',
      burned_at: body.burned_at ?? null,
      retention_notice: RETENTION_NOTICE,
    }
  }

  /**
   * POST /v1/context.request -> asks the app to push a fresh window on its next poll.
   * `wantText: true` asks the app to show the human a consent prompt first. Approval is not
   * guaranteed: a decline records `text_state: 'declined'` and keeps nothing.
   */
  async function requestContext ({ tabId, sessionId, wantText = false } = {}) {
    const id = require(tabId, 'tab_id_missing', 'tabId is required.')
    const session = nonempty(sessionId) ? sessionId.trim() : await sessionFor(id)
    const wantsText = wantText === true
    const { body } = await send('POST', '/v1/context.request', {
      body: { tab_id: id, session_id: session, want_text: wantsText },
    })
    const warnings = []
    if (wantsText && body.want_text !== true) {
      // The flag was ignored (contract v2 relay, or RELAY_TEXT_RETENTION=0). Say so instead of
      // leaving the caller to believe a consent prompt is pending.
      warnings.push('want_text_unsupported: this relay did not acknowledge want_text (contract v2 ' +
        'or RELAY_TEXT_RETENTION=0); the push will update counters only and include=text will ' +
        'return no text.')
    }
    const note = wantsText
      ? 'the app asks a human before it may push text; only an allow makes the push carry ' +
        'retain_text. If the human declines, the relay records text_state "declined" and keeps no ' +
        'text, so include_text will answer context_text_declined (409). One consent covers one push ' +
        'and one read, so ask again for the next window.'
      : 'the app pushes the window on its next 1 s poll; the relay then keeps the counters only ' +
        '(text needs want_text:true and a human approval), so follow up with getContext() for ' +
        'metadata, not for text.'
    if (typeof body.retargeted_from === 'string') {
      // The relay moved the request to its only online tab because the requested one was stale.
      warnings.push(`tab_retargeted: ${body.retargeted_from} is offline and the relay asked ` +
        `${body.tab_id ?? '(unknown)'} for the window instead.`)
    }
    return { ...body, want_text: wantsText, note, ...(warnings.length ? { warnings } : {}) }
  }

  /**
   * POST /v1/proposal -> the ONLY way Hermes asks the app to run something. The relay stores the
   * proposal; the app shows it to the human and executes it. `risk` is mandatory.
   */
  async function createProposal ({ tabId, command, risk, why, sessionId, ttlSeconds } = {}) {
    const id = require(tabId, 'tab_id_missing', 'tabId is required.')
    const cmd = require(command, 'command_missing', 'command is required.')
    if (cmd.length > 4096) {
      throw new RelayError('command_too_long', 'command is longer than the relay limit of 4096 characters.')
    }
    if (!RISKS.has(risk)) {
      throw new RelayError('risk_required',
        'risk is required and must be "read", "write" or "danger" — the tier decides whether the app ' +
        'auto-runs the command, waits for Enter, or demands a four-digit confirmation code. This ' +
        'tool refuses to pick a safety level for you.')
    }
    if (why !== undefined && typeof why !== 'string') throw new RelayError('relay_bad_request', 'why must be a string.')
    const session = nonempty(sessionId) ? sessionId.trim() : await sessionFor(id)
    const { body } = await send('POST', '/v1/proposal', {
      body: { tab_id: id, session_id: session, risk, command: cmd, ...(nonempty(why) ? { why: why.trim() } : {}) },
    })
    const warnings = []
    if (ttlSeconds !== undefined) {
      const asked = Number(ttlSeconds)
      if (!Number.isFinite(asked) || asked <= 0) throw new RelayError('ttl_invalid', 'ttlSeconds must be a positive number.')
      if (Math.abs(asked * 1000 - RELAY_TTL_MS) > 1000) {
        warnings.push(`relay_ttl_is_fixed: the relay ignores a client ttl and expires every proposal ` +
          `after ${RELAY_TTL_MS / 1000} s (you asked for ${asked} s)`)
      }
    }
    if (typeof body.retargeted_from === 'string') {
      // The relay moved the proposal to its only online tab because the requested one was stale.
      // Report it: the caller's `tab_id` is NOT where the bar will appear.
      warnings.push(`tab_retargeted: ${body.retargeted_from} is offline and the relay addressed the ` +
        `proposal to ${body.tab_id ?? '(unknown)'} instead; dispatch with the tab_id/session_id in ` +
        'this response.')
    }
    // A retargeted proposal carries the live tab's session: never overwrite it with the stale one
    // `sessionFor(id)` returned a moment ago.
    const effectiveSession = nonempty(body.session_id) ? body.session_id : session
    return { ...body, session_id: effectiveSession, ...(warnings.length ? { warnings } : {}) }
  }

  /** GET /v1/proposal/:id -> {status, rejection_reason, attempts_left, expires_at, rejected_at?} */
  async function getProposal (proposalId) {
    const id = require(proposalId, 'proposal_id_missing', 'proposalId is required.')
    const { body } = await send('GET', `/v1/proposal/${encodeURIComponent(id)}`)
    return body
  }

  /** POST /v1/proposal/:id/reject — the human's (or the bot's) refusal, stored by the relay. */
  async function reject (proposalId, reason) {
    const id = require(proposalId, 'proposal_id_missing', 'proposalId is required.')
    const why = require(reason, 'reason_missing', 'reason is required: the rejection is shown to the user.')
    const { body } = await send('POST', `/v1/proposal/${encodeURIComponent(id)}/reject`, { body: { reason: why } })
    return body
  }

  /**
   * POST /v1/command.dispatch — carries the Idempotency-Key. A caller-supplied commandId is
   * mandatory: a freshly generated key per call would make a retry execute twice.
   */
  async function dispatch ({ proposalId, commandId, tabId, sessionId, confirm } = {}) {
    const proposal = require(proposalId, 'proposal_id_missing', 'proposalId is required.')
    const command = require(commandId, 'command_id_missing',
      'commandId is required: it is the Idempotency-Key, so a retry of the same approval cannot execute twice.')
    const tab = require(tabId, 'tab_id_missing', 'tabId is required.')
    if (!nonempty(sessionId)) throw new RelayError('session_id_missing', 'sessionId is required (listTabs() gives it).')
    const body = { proposal_id: proposal, command_id: command, tab_id: tab.trim(), session_id: sessionId.trim() }
    if (confirm !== undefined) body.confirm = String(confirm)
    const response = await send('POST', '/v1/command.dispatch', {
      body,
      headers: { 'Idempotency-Key': command },
    })
    const replay = response.headers?.get?.('Idempotent-Replay') === 'true'
    return replay
      ? { replay: true, execution: null, note: 'same Idempotency-Key as an earlier dispatch: the relay executed once.' }
      : { replay: false, execution: response.body }
  }

  return {
    listTabs,
    getContext,
    requestContext,
    createProposal,
    getProposal,
    reject,
    dispatch,
    /** Safe identity: no token, no headers. */
    describe: () => ({ ...describeProfile({ profile, relayUrl: origin, token: bearer }), timeout_ms: timeout }),
  }
}
