// contract: v58
// relayClient.mjs — the HERMES-side HTTP client for relay v2 (smartssh/relay/server.mjs).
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
//  * `getContext()` reports `terminal_text: null` with a reason. The v2 relay is a metadata ledger
//    (smartssh/relay-contract.md, "Retention and privacy"): it stores counts and drops the text, so
//    a client must never let a caller believe counters are content.
import { describe as describeProfile } from './profiles.mjs'

export const DEFAULT_TIMEOUT_MS = 5000
export const RELAY_TTL_MS = 120_000

/** Why `getContext()` can never hand back terminal text on this contract. */
export const CONTEXT_TEXT_UNAVAILABLE =
  'relay v2 keeps counters only (line_count/truncated_lines/redacted_segments/severity/range) and ' +
  'drops the window text it validated; no route returns terminal content ' +
  '(smartssh/relay-contract.md#retention-and-privacy)'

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
  for (const key of ['attempts_left', 'dropped_lines']) {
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

  /**
   * GET /v1/tabs/:id/context -> stored metadata for the last push, plus an explicit statement that
   * the terminal text itself is not available on this contract.
   */
  async function getContext (tabId) {
    const id = require(tabId, 'tab_id_missing', 'tabId is required.')
    const { body } = await send('GET', `/v1/tabs/${encodeURIComponent(id)}/context`)
    return { ...body, terminal_text: null, terminal_text_unavailable: CONTEXT_TEXT_UNAVAILABLE }
  }

  /** POST /v1/context.request -> asks the app to push a fresh window on its next poll. */
  async function requestContext ({ tabId, sessionId } = {}) {
    const id = require(tabId, 'tab_id_missing', 'tabId is required.')
    const session = nonempty(sessionId) ? sessionId.trim() : await sessionFor(id)
    const { body } = await send('POST', '/v1/context.request', { body: { tab_id: id, session_id: session } })
    return { ...body, note: 'the app pushes the window on its next 1 s poll; the relay then keeps the ' +
      'counters only, so follow up with getContext() for metadata, not for text.' }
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
    return { ...body, session_id: session, ...(warnings.length ? { warnings } : {}) }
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
