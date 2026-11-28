// contract: v59
// hermesConnection.mjs — "which Hermes profile does this copy of SmartSSH talk to?"
//
// The operator's rule (2026-11-29): SmartSSH must be able to *pick* a profile, no new profile has to
// be created for it, and Hermes ↔ SmartSSH never travels over SSH. This module is the app-side half
// of that: a selection (profile + relay endpoint + token presence) is turned into either
// `configured: true` or a readable refusal, and every network call is plain HTTP against the relay.
//
// Three invariants, each of which a test would catch if it broke:
//
//   1. **No profile, no connection.** An empty/blank profile is not "any profile", not "the default
//      one": `resolveSelection()` answers `configured:false, code:'profile_missing'` and
//      `testConnection()` returns that refusal *without calling fetch at all*. There is no default
//      profile name anywhere in this file, and none may be added — a guess here means one bot's
//      authority silently borrowed by another.
//   2. **HTTP only.** `ssh://` (and every non-http scheme) is refused with a message that says SSH is
//      not a transport for this link; plain `http:` is accepted for loopback and refused for a
//      remote host, where `https:` is required. An ssh tunnel cannot be reintroduced by editing a
//      setting field.
//   3. **The token never leaves the header.** It goes into `Authorization: Bearer …` and into
//      nothing else: no message, no code, no returned object field, no error string. Every refusal
//      is built from the endpoint and the status code alone.
//
// The one deliberate exception to invariant 1 is `listProfiles()`: the picker has to talk to the
// relay *before* a profile exists, so it requires only the endpoint + token. Everything operational
// (testing the connection, resolving the live configuration) requires the whole selection.

// The relay's own default port (`serveRelay.mjs`, `smartssh/README.md`): the field is free text,
// but a fresh install must point at the relay the repo actually ships, or the first test is red for
// a reason that has nothing to do with the operator.
export const DEFAULT_RELAY_URL = 'http://127.0.0.1:8787'
export const PROFILES_PATH = '/v1/profiles'
export const TABS_PATH = '/v1/tabs'
export const DEFAULT_TIMEOUT_MS = 3000

/** Stable machine codes. `ok` is the only one a caller may treat as success. */
export const CODES = Object.freeze({
  ok: 'ok',
  profile_missing: 'profile_missing',
  profile_invalid: 'profile_invalid',
  relay_url_missing: 'relay_url_missing',
  relay_url_invalid: 'relay_url_invalid',
  relay_url_not_http: 'relay_url_not_http',
  relay_url_insecure: 'relay_url_insecure',
  token_missing: 'token_missing',
  token_invalid: 'token_invalid',
  relay_unreachable: 'relay_unreachable',
  relay_timeout: 'relay_timeout',
  relay_bad_response: 'relay_bad_response',
  unexpected_status: 'unexpected_status',
})

/** A plain profile name — the same shape `smartssh/hermes/profiles.mjs` accepts on disk. */
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0:0:0:0:0:0:0:1'])

const nonempty = value => typeof value === 'string' && value.trim().length > 0

/**
 * The sentence the human reads. One function, so the app never invents a second wording and a test
 * can assert on the copy instead of on a template.
 */
export function statusMessage (code, detail = {}) {
  const where = nonempty(detail.relayUrl) ? detail.relayUrl : '（未填）'
  switch (code) {
    case CODES.ok:
      return `已連上 relay ${where}（${detail.tabs ?? 0} 個 tab 註冊中）。`
    case CODES.profile_missing:
      return '尚未選擇 Hermes profile：Hermes 連線功能已停用，不會連 relay。' +
        '請在設定頁「Hermes 連線」選擇一個已存在的 profile。'
    case CODES.profile_invalid:
      return `profile 名稱 ${JSON.stringify(detail.profile ?? '')} 不合法：只可用字母、數字、點、底線、減號（不可有路徑分隔符）。`
    case CODES.relay_url_missing:
      return '尚未填寫 relay 端點（例如 http://127.0.0.1:8787）；Hermes 連線功能已停用。'
    case CODES.relay_url_invalid:
      return `relay 端點 ${JSON.stringify(String(detail.relayUrl ?? ''))} 不是絕對 http(s) URL，例如 http://127.0.0.1:8787。`
    case CODES.relay_url_not_http:
      return `relay 端點用了 ${detail.protocol ?? '非 http'} —— Hermes 與 SmartSSH 只走 HTTP，ssh:// 及 ssh 隧道都不是傳輸方式。` +
        '請填 http://127.0.0.1:8787 這類 loopback 位址，或遠端 relay 的 https:// URL。'
    case CODES.relay_url_insecure:
      return `relay 端點 ${where} 是非 loopback 的明文 http；遠端 relay 必須用 https://。`
    case CODES.token_missing:
      return '尚未設定 relay token：Hermes 連線功能已停用。token 只存放於 0600 檔案，不會寫進設定檔或日誌。'
    case CODES.token_invalid:
      return `連線被拒（HTTP 401 token_invalid）：relay ${where} 不接受這個 token。請在設定頁重新輸入 relay token。`
    case CODES.relay_unreachable:
      return `連不上 relay ${where}（${detail.cause ?? 'no answer'}）：relay 未啟動、位址或 port 不對，或防火牆擋住。`
    case CODES.relay_timeout:
      return `relay ${where} 在 ${detail.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms 內沒有回應（timeout）。`
    case CODES.relay_bad_response:
      return `relay ${where} 的回應不是可讀的 JSON（${detail.cause ?? 'parse error'}）。`
    case CODES.unexpected_status:
    default:
      return `relay ${where} 回應 HTTP ${detail.status ?? '?'}（預期 200）：請檢查 relay 版本與位址。`
  }
}

/**
 * Validate + normalise the relay endpoint.
 * @returns {{ok: boolean, relayUrl: string, code: string, message: string}}
 */
export function normalizeRelayUrl (raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) {
    return { ok: false, relayUrl: '', code: CODES.relay_url_missing, message: statusMessage(CODES.relay_url_missing) }
  }
  let url
  try {
    url = new URL(text)
  } catch {
    return { ok: false, relayUrl: text, code: CODES.relay_url_invalid, message: statusMessage(CODES.relay_url_invalid, { relayUrl: text }) }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {
      ok: false, relayUrl: text, code: CODES.relay_url_not_http,
      message: statusMessage(CODES.relay_url_not_http, { protocol: url.protocol, relayUrl: text }),
    }
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, relayUrl: text, code: CODES.relay_url_insecure, message: statusMessage(CODES.relay_url_insecure, { relayUrl: url.origin }) }
  }
  if (url.username || url.password) {
    return {
      ok: false, relayUrl: text, code: CODES.relay_url_invalid,
      message: 'relay 端點不可夾帶帳號密碼；token 只從 0600 token 檔讀取，不放在 URL 內。',
    }
  }
  return { ok: true, relayUrl: url.origin, code: CODES.ok, message: '' }
}

/**
 * The selection decision the whole card turns on.
 * @param {{profile?: string, relayUrl?: string, hasToken?: boolean}} selection
 * @returns {{configured: boolean, profile: string, relayUrl: string, code: string, message: string}}
 */
export function resolveSelection ({ profile, relayUrl, hasToken } = {}) {
  const name = typeof profile === 'string' ? profile.trim() : ''
  if (name.length === 0) {
    return { configured: false, profile: '', relayUrl: '', code: CODES.profile_missing, message: statusMessage(CODES.profile_missing) }
  }
  if (!PROFILE_NAME.test(name)) {
    return {
      configured: false, profile: name, relayUrl: '', code: CODES.profile_invalid,
      message: statusMessage(CODES.profile_invalid, { profile: name }),
    }
  }
  const endpoint = normalizeRelayUrl(relayUrl)
  if (!endpoint.ok) {
    return { configured: false, profile: name, relayUrl: endpoint.relayUrl, code: endpoint.code, message: endpoint.message }
  }
  if (hasToken !== true) {
    return {
      configured: false, profile: name, relayUrl: endpoint.relayUrl, code: CODES.token_missing,
      message: statusMessage(CODES.token_missing),
    }
  }
  return { configured: true, profile: name, relayUrl: endpoint.relayUrl, code: CODES.ok, message: '' }
}

/** Readable cause for a thrown fetch, without ever echoing a header or the request. */
function networkCause (error) {
  const code = error?.cause?.code ?? error?.code ?? ''
  const message = typeof error?.cause?.message === 'string' ? error.cause.message : String(error?.message ?? 'no answer')
  return (code ? `${code}: ${message}` : message).slice(0, 200)
}

/**
 * One authenticated GET. The token is read here and nowhere else, and it is never placed in a
 * returned value or a message.
 * @returns {Promise<{ok: boolean, status: number, body: any, code: string, message: string}>}
 */
async function getJson ({ relayUrl, token, path, fetchImpl, timeoutMs }) {
  const send = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof send !== 'function') {
    return { ok: false, status: 0, body: null, code: CODES.relay_unreachable, message: 'this runtime has no fetch()' }
  }
  let response
  try {
    response = await send(`${relayUrl}${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    // An aborted request is a timeout, not an unreachable relay: the two need different advice.
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return { ok: false, status: 0, body: null, code: CODES.relay_timeout, message: statusMessage(CODES.relay_timeout, { relayUrl, timeoutMs }) }
    }
    return {
      ok: false, status: 0, body: null, code: CODES.relay_unreachable,
      message: statusMessage(CODES.relay_unreachable, { relayUrl, cause: networkCause(error) }),
    }
  }
  if (response.status === 401) {
    return { ok: false, status: 401, body: null, code: CODES.token_invalid, message: statusMessage(CODES.token_invalid, { relayUrl }) }
  }
  if (response.status !== 200) {
    return {
      ok: false, status: response.status, body: null, code: CODES.unexpected_status,
      message: statusMessage(CODES.unexpected_status, { relayUrl, status: response.status }),
    }
  }
  let body
  try {
    body = await response.json()
  } catch (error) {
    return {
      ok: false, status: 200, body: null, code: CODES.relay_bad_response,
      message: statusMessage(CODES.relay_bad_response, { relayUrl, cause: String(error?.message ?? 'parse error').slice(0, 120) }),
    }
  }
  return { ok: true, status: 200, body, code: CODES.ok, message: '' }
}

/**
 * The profile list the picker offers: `GET /v1/profiles` on the relay, names sorted and deduped.
 * Needs the endpoint and the token (there is no profile yet — that is the point of the call), and
 * nothing else. Names are never invented here and never filtered against a built-in list.
 * @returns {Promise<{ok: boolean, profiles: string[], code: string, message: string}>}
 */
export async function listProfiles ({ relayUrl, token, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const endpoint = normalizeRelayUrl(relayUrl)
  if (!endpoint.ok) return { ok: false, profiles: [], code: endpoint.code, message: endpoint.message }
  if (!nonempty(token)) return { ok: false, profiles: [], code: CODES.token_missing, message: statusMessage(CODES.token_missing) }
  const result = await getJson({ relayUrl: endpoint.relayUrl, token, path: PROFILES_PATH, fetchImpl, timeoutMs })
  if (!result.ok) return { ok: false, profiles: [], code: result.code, message: result.message }
  const raw = Array.isArray(result.body?.profiles) ? result.body.profiles : null
  if (raw === null) {
    return {
      ok: false, profiles: [], code: CODES.relay_bad_response,
      message: `relay ${endpoint.relayUrl} 的 ${PROFILES_PATH} 回應沒有 profiles 陣列，無法列出 profile。`,
    }
  }
  const profiles = [...new Set(raw.filter(name => typeof name === 'string').map(name => name.trim()).filter(name => PROFILE_NAME.test(name)))]
    .sort((a, b) => a.localeCompare(b))
  return { ok: true, profiles, code: CODES.ok, message: profiles.length === 0
    ? `relay ${endpoint.relayUrl} 回報 0 個 profile：請先在 Hermes 建立 profile，或在 relay 端設定 SMARTSSH_HERMES_PROFILES_DIR。`
    : `relay ${endpoint.relayUrl} 回報 ${profiles.length} 個 profile。` }
}

/**
 * The "測試連線" button: `GET /v1/tabs` with the whole selection applied.
 *
 * With no profile (or no endpoint/token) it refuses **before** any network call — `attempted:false`
 * and the caller's fetch is never invoked. That is the fail-closed half of the card, and the reason
 * a fresh install cannot quietly talk to a relay it was never configured for.
 * @returns {Promise<{ok: boolean, attempted: boolean, status: number, tabs: number, code: string, message: string}>}
 */
export async function testConnection ({ profile, relayUrl, token, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const selection = resolveSelection({ profile, relayUrl, hasToken: nonempty(token) })
  if (!selection.configured) {
    return { ok: false, attempted: false, status: 0, tabs: 0, code: selection.code, message: selection.message }
  }
  const result = await getJson({
    relayUrl: selection.relayUrl, token, path: TABS_PATH, fetchImpl, timeoutMs,
  })
  if (!result.ok) return { ok: false, attempted: true, status: result.status, tabs: 0, code: result.code, message: result.message }
  const tabs = Array.isArray(result.body?.tabs) ? result.body.tabs.length : 0
  return {
    ok: true, attempted: true, status: 200, tabs, code: CODES.ok,
    message: statusMessage(CODES.ok, { relayUrl: selection.relayUrl, tabs }),
  }
}

/**
 * A safe identity for logs and settings UI: the profile and the endpoint, never the token, never a
 * header. `token_present` is a boolean, so "did I save one" survives without the value.
 */
export function describeConnection ({ profile, relayUrl, token } = {}) {
  return {
    profile: typeof profile === 'string' ? profile : '',
    relay_url: typeof relayUrl === 'string' ? relayUrl : '',
    token_present: nonempty(token),
  }
}
