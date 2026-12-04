// contract: v59
// relayClient.mjs — the app-side HTTP client for relay v2 (smartssh/relay/server.mjs).
//
// Until this file existed the exe had no connection to the relay at all: every relay route was
// reachable only from tests. This client is the missing wire. Design rules, deliberately narrow:
//
//  * The token lives in this closure and in the `Authorization` header. It is never placed in a
//    URL, a log line, an error message, or any returned object — `describe()` reports only whether
//    a token is present, never its value.
//  * Pushed context is built by `buildContextPush()` from smartssh/core (which already runs
//    `redact()`), and the built text is redacted a second time here as a fail-closed check. A raw
//    secret cannot leave this process even if a future core change loosens the first pass.
//  * Failures are typed (`RelayError.code`) so the caller can map them onto bar states without
//    re-parsing messages: `relay_token_invalid` -> offline(token), `network`/`timeout` ->
//    offline(network), `expired` -> expired, `stale_approval`/`confirm_mismatch` -> aborted.
//  * Contract v3 text retention is consent-only. `pushContext(input, options)` carries the human's
//    per-read decision (`retain_text`/`request_id`/`declined`) and nothing else about consent: with no
//    options the body is byte-equal v2, and the retention path drops `enabledRules` so redaction can
//    only ever run wider. The v3 refusal codes stay distinct (`retain_not_requested`,
//    `retention_requires_default_rules`, `context_text_declined`, `context_text_burned`,
//    `context_text_expired`) instead of collapsing into `bad_request`.
//  * No new dependency: `globalThis.fetch` (injectable) plus an AbortController per request, so a
//    dead relay rejects instead of hanging the UI.
import { buildContextPush } from '../core/pushPayload.mjs'
import { redact } from '../core/redact.mjs'

export const DEFAULT_TIMEOUT_MS = 5000

/** Every code a caller may need to branch on. Anything else is a relay `internal_error`. */
export const RELAY_ERROR_CODES = Object.freeze([
  'relay_token_invalid', 'network', 'timeout', 'expired', 'proposal_done',
  'stale_approval', 'confirm_mismatch', 'bad_request', 'not_found',
  'truncation_refused', 'unavailable', 'internal_error', 'redaction_incomplete',
  'context_line_mismatch',
  // contract v3 (consent-gated text retention). Each keeps its own code: folding any of these
  // into `bad_request` would hide the difference between "the relay refused to keep text",
  // "the human declined", "the single read was already used" and "the 120 s window closed".
  'retain_not_requested', 'retention_requires_default_rules',
  'context_text_declined', 'context_text_burned', 'context_text_expired',
])

/**
 * v3 refusal codes, mapped 1:1 from the relay's `error` field. Status alone cannot separate them —
 * `context_text_burned` and `context_text_expired` are both 410 — so the wire code is the source
 * and the status is only a fallback.
 */
const RETENTION_CODES = Object.freeze([
  'retain_not_requested', 'retention_requires_default_rules',
  'context_text_declined', 'context_text_burned', 'context_text_expired',
])

export class RelayError extends Error {
  constructor (code, { status = 0, relayCode = '', fields = {} } = {}) {
    super(`relay request failed: ${code}`)
    this.name = 'RelayError'
    this.code = code
    this.status = status
    this.relayCode = relayCode
    this.transient = code === 'network' || code === 'timeout'
    Object.assign(this, fields)
  }
}

const TOKEN_INVALID = 'relay_token_invalid'

function relayErrorFromResponse (status, body) {
  const relayCode = typeof body?.error === 'string' ? body.error : ''
  const fields = {}
  for (const key of ['attempts_left', 'dropped_lines', 'retry_after']) {
    if (body?.[key] !== undefined) fields[key] = body[key]
  }
  if (status === 401 || relayCode === 'token_invalid') {
    return new RelayError(TOKEN_INVALID, { status, relayCode: 'token_invalid' })
  }
  const byRelayCode = {
    proposal_dead: 'expired',
    proposal_done: 'proposal_done',
    stale_approval: 'stale_approval',
    confirm_mismatch: 'confirm_mismatch',
    missing_idempotency_key: 'bad_request',
    bad_request: 'bad_request',
    not_found: 'not_found',
    // A tab whose session the relay disagrees with is, from the app's side, a tab the relay does
    // not have: registering again is the repair, exactly as for `not_found` (contract v60).
    session_mismatch: 'not_found',
    truncation_refused: 'truncation_refused',
    internal_error: 'internal_error',
  }
  if (byRelayCode[relayCode]) return new RelayError(byRelayCode[relayCode], { status, relayCode, fields })
  if (RETENTION_CODES.includes(relayCode)) return new RelayError(relayCode, { status, relayCode, fields })
  const byStatus = {
    400: 'bad_request',
    404: 'not_found',
    413: 'truncation_refused',
    503: 'unavailable',
  }
  return new RelayError(byStatus[status] ?? 'internal_error', { status, relayCode, fields })
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0

function safeDecode (text) {
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * @param {object} options
 * @param {string} options.baseUrl  e.g. http://127.0.0.1:8787 (no trailing slash required)
 * @param {string} options.token    relay bearer token; never logged, never returned
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]  per-request timeout; 0 disables it
 * @param {(text: string) => void} [options.logger]  optional, receives no tokens (unused by default)
 */
export function createRelayClient ({ baseUrl, token, fetchImpl, now, timeoutMs } = {}) {
  if (!nonempty(baseUrl)) throw new RelayError('bad_request', { relayCode: 'base_url_missing' })
  const origin = String(baseUrl).replace(/\/+$/, '')
  const bearer = typeof token === 'string' ? token : ''
  const hasToken = nonempty(bearer)
  const doFetch = fetchImpl ?? globalThis.fetch?.bind(globalThis)
  const clock = typeof now === 'function' ? now : () => Date.now()
  const timeout = timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Math.max(0, Number(timeoutMs) || 0)

  function authHeader () {
    // A token with CR/LF would split the header; refuse instead of sending something else.
    if (/[\r\n]/.test(bearer)) throw new RelayError(TOKEN_INVALID, { relayCode: 'token_malformed' })
    return hasToken ? { Authorization: 'Bearer ' + bearer } : null
  }

  async function send (method, path, { body, headers = {} } = {}) {
    if (!hasToken) throw new RelayError(TOKEN_INVALID, { relayCode: 'token_missing' })
    if (typeof doFetch !== 'function') throw new RelayError('network', { relayCode: 'fetch_missing' })
    const auth = authHeader()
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
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...auth,
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller?.signal,
      })
      text = await response.text()
    } catch (cause) {
      const aborted = cause?.name === 'AbortError' || controller?.signal?.aborted === true
      // Deliberately no cause object and no URL: either could carry caller-supplied secrets.
      throw new RelayError(aborted ? 'timeout' : 'network', { relayCode: cause?.name ?? 'fetch_failed' })
    } finally {
      if (timer) clearTimeout(timer)
    }
    const parsed = safeDecode(text)
    if (!response.ok || response.status === 401) throw relayErrorFromResponse(response.status, parsed)
    return { body: parsed, headers: response.headers }
  }

  /**
   * Push the terminal window. `input` is the buildContextPush() input plus `session_id`:
   * `{ session_id, trigger, tab_id, host, lines, range: {fromLine, toLine, at?}, enabledRules?, prompt_sample? }`.
   *
   * `options` is the contract v3 retention consent of the human reading this request:
   *   `{ retain_text: true, request_id }` — the person allowed the relay to keep the redacted
   *                                        window for one 120 s read;
   *   `{ retain_text: false, request_id, declined: true }` — the person declined (or no UI was
   *                                        available): counters only, the request is consumed, and
   *                                        the relay records `text_declined` instead of text.
   * With no options the request body is byte-equal v2: no `retain_text`, `request_id` or `declined`
   * field is serialised at all, so an unconsented push cannot be distinguished from v2 on the wire.
   *
   * Retention never narrows redaction: `enabledRules` is dropped from the build input whenever
   * `retain_text` is true (the relay answers `400 retention_requires_default_rules` otherwise, and
   * the app side must not ask for a narrower allowlist either). Dropping it runs every rule.
   */
  async function pushContext (input = {}, options = {}) {
    if (!nonempty(input.session_id)) {
      throw new RelayError('bad_request', { relayCode: 'session_id_missing' })
    }
    const retain = options?.retain_text === true
    const declined = options?.declined === true
    const requestId = nonempty(options?.request_id) ? options.request_id : undefined
    if (retain && declined) throw new RelayError('bad_request', { relayCode: 'retain_and_declined' })
    // A retention push without the request it belongs to can never be accepted by the relay and,
    // worse, would store text against the wrong consent. Refuse locally; nothing is sent.
    if ((retain || declined) && requestId === undefined) {
      throw new RelayError('bad_request', { relayCode: 'request_id_missing' })
    }
    const range = { at: clock(), ...(input.range ?? {}) }
    // buildContextPush() is the producer contract: trigger/range/truncation + redact().
    let payload
    try {
      const source = retain ? { ...input, enabledRules: undefined } : input
      payload = buildContextPush({ ...source, range })
    } catch (error) {
      // Core error messages can quote terminal text; replace them before they can reach a log.
      throw new RelayError('bad_request', {
        relayCode: typeof error?.code === 'string' ? error.code : 'context_invalid',
      })
    }
    // Fail-closed second pass: if anything secret-like survived the first redaction, refuse to send.
    let residual
    try {
      residual = redact(payload.text)
    } catch {
      throw new RelayError('redaction_incomplete', { relayCode: 'redaction_check_failed' })
    }
    if (residual.masks.length > 0) {
      throw new RelayError('redaction_incomplete', { relayCode: 'redaction_incomplete' })
    }
    // The relay rejects a push whose line_count disagrees with the text it receives. Multiline
    // redaction (private keys) can change the newline count, so refuse here instead of 400-blind.
    if (payload.line_count !== payload.text.split('\n').length) {
      throw new RelayError('context_line_mismatch', { relayCode: 'context_line_mismatch' })
    }
    const { prompt_sample } = input
    const body = {
      ...payload,
      session_id: input.session_id,
      ...(typeof prompt_sample === 'string' && prompt_sample.length ? { prompt_sample } : {}),
    }
    // Explicit fields only on the consent path — an unconsented push stays byte-equal v2.
    if (retain) {
      body.retain_text = true
      body.request_id = requestId
    } else if (declined) {
      body.retain_text = false
      body.request_id = requestId
      body.declined = true
    }
    const { body: responseBody } = await send('POST', '/v1/context.push', { body })
    return responseBody
  }

  /**
   * POST /v1/context.request -> asks the app to push a fresh window on its next poll.
   * `wantText` (default false) is forwarded verbatim as `want_text`; the relay only stores text for
   * a request that carried it, and only after the person in the app allows that one read.
   */
  async function requestContext ({ tabId, sessionId, wantText } = {}) {
    if (!nonempty(tabId) || !nonempty(sessionId)) {
      throw new RelayError('bad_request', { relayCode: 'context_request_fields_missing' })
    }
    const { body } = await send('POST', '/v1/context.request', {
      body: { tab_id: tabId, session_id: sessionId, want_text: wantText === true },
    })
    return body
  }

  /**
   * POST /v1/tabs -> registers this tab with the relay (no terminal text).
   *
   * `port`/`user` are the rest of the real target the tab registered. They are additive to the
   * body — the relay ledger keys on `tab_id` and shows `host`, and it ignores the two extra fields —
   * so the app can name the machine without a protocol change (agent command path, 2026-12-04).
   */
  async function registerTab ({ tabId, sessionId, host, port, user } = {}) {
    if (!nonempty(tabId) || !nonempty(sessionId) || !nonempty(host)) {
      throw new RelayError('bad_request', { relayCode: 'tab_fields_missing' })
    }
    const entry = { tab_id: tabId, session_id: sessionId, host }
    if (Number.isSafeInteger(port) && port > 0) entry.port = port
    if (nonempty(user)) entry.user = user
    const { body } = await send('POST', '/v1/tabs', { body: entry })
    return body
  }

  /**
   * POST /v1/tabs/:tab_id/heartbeat -> {tab_id, last_seen, heartbeat_count} (contract v60).
   * A beat is liveness only: the relay moves `last_seen` and nothing else, so `line_count` and
   * `range` cannot be changed from here. `404 not_found` means the relay forgot this tab (a
   * restart) and the caller has to register again.
   */
  async function heartbeat ({ tabId, sessionId, lineCount, at } = {}) {
    if (!nonempty(tabId)) throw new RelayError('bad_request', { relayCode: 'tab_id_missing' })
    const body = { tab_id: tabId }
    if (nonempty(sessionId)) body.session_id = sessionId
    if (Number.isSafeInteger(lineCount) && lineCount >= 0) body.line_count = lineCount
    if (Number.isSafeInteger(at)) body.at = at
    const { body: responseBody } = await send('POST', `/v1/tabs/${encodeURIComponent(tabId)}/heartbeat`, { body })
    return responseBody
  }

  /** GET /v1/inbox/:tab_id -> {tab_id, prompt: {token, trusted, samples}|null, items: [...]} */
  async function inbox (tabId) {
    if (!nonempty(tabId)) throw new RelayError('bad_request', { relayCode: 'tab_id_missing' })
    const { body } = await send('GET', `/v1/inbox/${encodeURIComponent(tabId)}`)
    return body
  }

  async function getProposal (proposalId) {
    if (!nonempty(proposalId)) throw new RelayError('bad_request', { relayCode: 'proposal_id_missing' })
    const { body } = await send('GET', `/v1/proposal/${encodeURIComponent(proposalId)}`)
    return body
  }

  async function rejectProposal (proposalId, { reason, ts } = {}) {
    if (!nonempty(proposalId)) throw new RelayError('bad_request', { relayCode: 'proposal_id_missing' })
    if (!nonempty(reason)) throw new RelayError('bad_request', { relayCode: 'reason_missing' })
    const body = { reason }
    if (ts !== undefined) body.ts = ts
    const { body: responseBody } = await send('POST', `/v1/proposal/${encodeURIComponent(proposalId)}/reject`, { body })
    return responseBody
  }

  /**
   * Dispatch an approved proposal. `Idempotency-Key` is always the command id, so a retry of the
   * same approval can never execute twice; a replay returns `{ replay: true, execution: null }`
   * instead of the execution that the first call created.
   */
  async function dispatch ({ commandId, proposalId, tabId, sessionId, confirm } = {}) {
    if (!nonempty(commandId)) throw new RelayError('bad_request', { relayCode: 'command_id_missing' })
    if (!nonempty(proposalId) || !nonempty(tabId) || !nonempty(sessionId)) {
      throw new RelayError('bad_request', { relayCode: 'dispatch_fields_missing' })
    }
    const body = { proposal_id: proposalId, command_id: commandId, tab_id: tabId, session_id: sessionId }
    if (confirm !== undefined) body.confirm = confirm
    const response = await send('POST', '/v1/command.dispatch', {
      body,
      headers: { 'Idempotency-Key': commandId },
    })
    const replay = response.headers?.get?.('Idempotent-Replay') === 'true'
    return replay ? { replay: true, execution: null } : { replay: false, execution: response.body }
  }

  return {
    pushContext,
    registerTab,
    heartbeat,
    inbox,
    requestContext,
    getProposal,
    rejectProposal,
    dispatch,
    /** Safe identity for diagnostics: no token, no headers. */
    describe: () => ({ baseUrl: origin, hasToken, timeoutMs: timeout }),
  }
}

/**
 * Build a client from resolved config; returns null when the relay is not configured, so the app
 * can show `offline` instead of throwing on startup.
 * @param {{baseUrl: string, token?: string, configured: boolean}} config
 */
export function createRelayClientFromConfig (config = {}, options = {}) {
  if (!config?.configured || !nonempty(config.baseUrl) || !nonempty(config.token)) return null
  return createRelayClient({ baseUrl: config.baseUrl, token: config.token, ...options })
}
