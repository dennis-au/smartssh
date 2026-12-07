// contract: v59
import { checkTarget, rejectReasonFor } from '../core/allowlist.mjs'
import { RELAY_ERROR_CODES, RelayError } from './relayClient.mjs'
import { contextPushInput, validPushWindow } from './contextPusher.mjs'

/**
 * The words the human actually reads before a terminal window may be retained. Contract v3 makes
 * this the only gate on text egress, so the copy is data a test can assert on rather than a string
 * buried in a template:
 *   - how much is read (the last 200 lines, the same cap buildContextPush applies),
 *   - that sensitive data was masked automatically,
 *   - that the content leaves this machine for the model provider and stays in the bot transcript,
 *   - that it can be read only once (120 s, then burned),
 *   - that redaction only covers known formats and residual data may remain.
 * No default is offered and there is no "remember this" — every request asks again.
 */
export const CONSENT_LINES = 200

/**
 * The short tick the loop uses right after it starts (see `start()`): S14's 5 s promise about a
 * visible refusal is measured from the operator's push, and a tab that just came up should not wait
 * a whole steady interval before its first look at the inbox.
 */
export const FAST_POLL_MS = 200
export const FAST_POLLS = 5

export function consentPrompt ({ lines = CONSENT_LINES } = {}) {
  return Object.freeze({
    title: 'Hermes 想讀取此 terminal 的內容',
    body: [
      `會讀取此 terminal 的最後 ${lines} 行（已自動遮蓋敏感資料：token、密碼、私鑰等已知格式）。`,
      '允許之後，這些已遮蓋的內容會離開本機、送到模型供應商，並留在 bot 的對話記錄。',
      'relay 只保留 120 秒，且只能讀一次：讀完即焚，之後無法再讀。',
      '注意：遮罩只覆蓋已知格式，仍可能殘留未識別的敏感資料。',
    ].join('\n'),
    allow: '允許讀取一次',
    decline: '拒絕',
    lines,
    singleUse: true,
  })
}

export function applyPromptEcho (target, prompt) {
  let token = ''
  let tokenTrusted = false
  try {
    if (prompt !== null && typeof prompt === 'object' && !Array.isArray(prompt)) {
      const candidate = prompt.token
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        tokenTrusted = prompt.trusted === true
        token = candidate
      }
    }
  } catch { /* unreadable echoes are treated as missing */ }
  try {
    if (typeof target === 'function') target(token, tokenTrusted)
    else target.setToken({ token, tokenTrusted })
    return tokenTrusted
  } catch {
    return false
  }
}

const read = value => typeof value === 'function' ? value() : value

function sampleCount (prompt) {
  const count = prompt?.samples
  return Number.isSafeInteger(count) && count >= 0 ? count : 0
}

/**
 * The window rule lives in `contextPusher.mjs` (contract v59) so the request-driven push and the
 * output-driven push cannot disagree about what a valid capture is.
 */
const validWindow = validPushWindow

export function createRelayWork ({
  client, service, apply, tabId, sessionId, host, registration, capture, sample, onProposal, pollMs = 1000, clock = Date.now, onEvent,
  confirmText, target, allowlist,
} = {}) {
  if (typeof client?.inbox !== 'function' || typeof client?.pushContext !== 'function' || !service) {
    throw new Error('createRelayWork requires an inbox/pushContext client and a proposal service')
  }

  const promptTarget = typeof apply === 'function' ? apply : service
  const nonempty = value => typeof value === 'string' && value.trim().length > 0

  /**
   * The target this tab actually is: host/port/user of the SSH profile it opened, or just the
   * registered host name for a local tab. A reader that throws must not become a wildcard, so a
   * failure falls back to the plain host (and the allowlist still has to name it).
   */
  function currentTarget () {
    try {
      const asked = read(target)
      if (asked !== null && typeof asked === 'object') return asked
    } catch { /* fall through to the host-only form */ }
    try {
      return { host: read(host) }
    } catch {
      return { host: '' }
    }
  }

  /**
   * SMARTSSH_ALLOWED_TARGETS. Nothing configured is the empty string, which the allowlist reads as
   * "deny every target" — the switch has no allow-all default, on purpose.
   */
  function currentAllowlist () {
    try {
      const value = read(allowlist)
      return typeof value === 'string' ? value : ''
    } catch {
      return ''
    }
  }
  let pollsSinceRegister = 0
  let inFlight = false
  let started = false
  let stopped = false
  let timer
  const fastTimers = []
  let lastTrusted
  let lastSamples

  /**
   * Ask the human who owns this terminal, and count only a literal `true` as consent.
   *
   * `confirmText` is the app UI port (a dialog the person clicks). No port at all — headless, a
   * test harness, a window that failed to open — is a decline, never an implicit allow. A thrown
   * or dismissed dialog is a decline for the same reason: silence must never be read as permission.
   */
  async function askConsent (requestId, lines) {
    if (typeof confirmText !== 'function') return { allowed: false, reason: 'no_ui' }
    let answer
    try {
      answer = await confirmText({ request_id: requestId, prompt: consentPrompt({ lines }) })
    } catch {
      return { allowed: false, reason: 'ui_failed' }
    }
    return answer === true
      ? { allowed: true, reason: 'allowed' }
      : { allowed: false, reason: 'declined' }
  }

  function emit (event) {
    try { onEvent?.(event) } catch { /* observers must not break the work loop */ }
  }

  function routeFailure (where, error) {
    const code = error instanceof RelayError && RELAY_ERROR_CODES.includes(error.code)
      ? error.code : 'internal_error'
    emit({ type: 'error', where, code })
    try {
      if (code === 'relay_token_invalid') service.noteOffline('token')
      else if (code === 'network' || code === 'timeout') service.noteOffline('network')
    } catch { /* the service may refuse the state change */ }
  }

  async function register () {
    if (stopped) return
    try {
      if (typeof client.registerTab !== 'function') return
      // `registration` carries the real target (host AND port/user) when the tab can name one;
      // `host` alone stays the fallback for a local shell. The relay ledger shows the host, and the
      // allowlist compares the full target, so both halves travel (agent command path, 2026-12-04).
      let entry = null
      try {
        const asked = typeof registration === 'function' ? registration() : null
        if (asked !== null && typeof asked === 'object' && typeof asked.host === 'string' && asked.host.trim().length > 0) {
          entry = { host: asked.host.trim() }
          if (Number.isSafeInteger(asked.port)) entry.port = asked.port
          if (typeof asked.user === 'string' && asked.user.length > 0) entry.user = asked.user
        }
      } catch { /* fall through to the host-only registration */ }
      if (entry === null) entry = { host: read(host) }
      await client.registerTab({ tabId: read(tabId), sessionId: read(sessionId), ...entry })
    } catch (error) {
      if (!stopped) routeFailure('register', error)
    }
  }

  async function poll () {
    if (inFlight || stopped) return { skipped: true }
    inFlight = true
    try {
      const tab = read(tabId)
      const box = await client.inbox(tab)
      if (stopped) return

      const trusted = applyPromptEcho(promptTarget, box?.prompt)
      const samples = sampleCount(box?.prompt)
      if (trusted !== lastTrusted || samples !== lastSamples) {
        lastTrusted = trusted
        lastSamples = samples
        emit({ type: 'prompt', trusted, samples })
      }

      for (const item of Array.isArray(box?.items) ? box.items : []) {
        if (stopped) return
        let where = 'inbox'
        try {
          const kind = item?.kind
          if (kind === 'context_request') {
            where = 'push'
            const win = capture()
            if (win === null || !validWindow(win)) {
              emit({ type: 'skipped', reason: win === null ? 'no_window' : 'bad_window' })
              continue
            }
            // Contract v3: text may only be retained when the person in the app allows this one read.
            const wantText = item?.want_text === true
            const requestId = typeof item?.request_id === 'string' && item.request_id.trim().length > 0
              ? item.request_id : undefined
            if (wantText && requestId === undefined) {
              // Without its request the consent can be neither granted nor declined on the wire.
              emit({ type: 'skipped', reason: 'request_id_missing' })
              continue
            }
            let consent
            if (wantText) {
              consent = await askConsent(requestId, Math.min(win.lines.length, CONSENT_LINES))
              if (stopped) return
              // Audit trail for the UI: which request was allowed/declined, and why. No text.
              emit({
                type: 'consent', requestId,
                decision: consent.allowed ? 'allowed' : 'declined', reason: consent.reason,
              })
            }
            const s = typeof sample === 'function' ? sample() : null
            // One builder (contextPusher.mjs): a request push and an output push are the same body
            // with a different explicit trigger, never two hand-kept copies of the shape.
            const input = contextPushInput({
              tabId: tab, sessionId: read(sessionId), host: read(host), win,
              promptSample: s, trigger: 'hermes_request', clock,
            })
            // Only a consented request carries the v3 fields; everything else stays byte-equal v2.
            const options = wantText
              ? (consent.allowed
                  ? { retain_text: true, request_id: requestId }
                  : { retain_text: false, request_id: requestId, declined: true })
              : undefined
            if (stopped) return
            const res = options
              ? await client.pushContext(input, options)
              : await client.pushContext(input)
            if (stopped) return
            const trusted = applyPromptEcho(promptTarget, res?.prompt ?? null)
            const pushed = { type: 'push', requestId: item.request_id, lines: win.lines.length, trusted,
              samples: sampleCount(res?.prompt) }
            if (wantText) {
              pushed.decision = consent.allowed ? 'allowed' : 'declined'
              // The relay's own verdict (booleans only — a push response never echoes text).
              pushed.retained = res?.retained?.text === true
            }
            emit(pushed)
          } else if (kind === 'proposal') {
            where = 'proposal'
            // The operator's allowlist decides whether a proposal may act on THIS tab's target.
            // A target outside the list is refused here, never handed to the bar, and the refusal
            // is sent back to the relay so the proposer learns why (fail-closed: an empty list
            // refuses everything).
            const verdict = checkTarget(currentAllowlist(), currentTarget())
            if (!verdict.allowed) {
              const reason = rejectReasonFor(verdict)
              let rejected = false
              try {
                if (typeof client.rejectProposal === 'function' && nonempty(item?.proposal_id)) {
                  await client.rejectProposal(item.proposal_id, { reason })
                  rejected = true
                }
              } catch (error) {
                // The relay being unreachable must not turn a denial into an execution.
                if (!stopped) routeFailure('reject', error)
              }
              emit({
                type: 'proposal_rejected', proposalId: item?.proposal_id, reason: verdict.reason,
                target: verdict.target, message: verdict.message, relayReason: reason, rejected,
              })
              continue
            }
            // The relay owns the target: hand the polled tab identity to the app so an approval can
            // check the proposal is addressed to THIS tab before it runs anything (t_d2f53aeb).
            // The app's answer matters: `queued:false` means the bar did NOT take it — most often
            // `already_dispatched` (this proposal already ran) or `busy` (a bar that was never
            // cleared). Swallowing that answer is how a proposal got executed twice (t_e08d1bf0).
            const accepted = typeof onProposal === 'function'
              ? await onProposal(item, { tabId: tab, sessionId: read(sessionId) })
              : await service.propose({ command: item.command, risk: item.risk, why: item.why ?? '', proposalId: item.proposal_id })
            if (!stopped) {
              if (accepted && accepted.queued === false) {
                emit({ type: 'proposal_ignored', proposalId: item.proposal_id, reason: accepted.reason })
              } else {
                emit({ type: 'proposal', proposalId: item.proposal_id, risk: item.risk })
              }
            }
          } else {
            emit({ type: 'ignored', kind })
          }
        } catch (error) {
          if (!stopped) routeFailure(where, error)
        }
      }
    } catch (error) {
      if (!stopped) routeFailure('inbox', error)
    } finally {
      inFlight = false
      if (started && !stopped && ++pollsSinceRegister === 60) {
        pollsSinceRegister = 0
        void register()
      }
    }
  }

  function start () {
    if (started || stopped) return
    started = true
    emit({ type: 'started' })
    void register()
    void poll()
    if (stopped) return
    // S14 (UAT v1.0.261, VM 210): the visible refusal of a refused command took 5.137 s against a
    // 5 s promise. The steady tick is 1 s, and this loop is (re)started by the app's own path
    // (start-up, and the rewire after a connection change), so the first second after it starts was
    // spent waiting rather than looking. The first polls therefore run on a short tick — a proposal
    // that was already queued when the loop began is refused in ≤ FAST_POLL_MS — and the loop then
    // settles on `pollMs`, so relay traffic per tab is unchanged in the steady state.
    for (let i = 1; i <= FAST_POLLS; i++) {
      const fast = setTimeout(poll, FAST_POLL_MS * i)
      fast.unref?.()
      fastTimers.push(fast)
    }
    timer = setInterval(poll, pollMs)
    timer.unref?.()
  }

  function stop () {
    stopped = true
    clearInterval(timer)
    for (const fast of fastTimers.splice(0)) clearTimeout(fast)
  }

  return { poll, start, stop, armed: () => service.armed(), client, schedule: () => ({ fastPollMs: FAST_POLL_MS, fastPolls: FAST_POLLS, pollMs }) }
}
