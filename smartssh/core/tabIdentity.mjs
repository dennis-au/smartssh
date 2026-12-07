// contract: v62
// tabIdentity.mjs — the one rule for "which machine is this tab", as the relay ledger must hold it.
//
// S17/S25 (UAT v1.0.261, 2026-12-07). The app already knew the real target and sent `port`/`user`
// with the registration (`core/tabTarget.mjs` → `app/relayClient.mjs`), but the relay's ledger row
// was built from three fields only (`tab_id`, `session_id`, `host`), so `GET /v1/tabs` never showed
// the port or the user. That row is the identity the allowlist compares as `host:port[:user]`, so a
// missing field is not cosmetic: a reader can only guess, and a guess is how a command lands on the
// wrong machine.
//
// The rule, in one place for both halves of the wire:
//
//   * `host` is required and is never invented here;
//   * a real host carries a port — an integer 1..65535. `''`, `0`, `"22"` and `22.5` are refused
//     rather than coerced, because a coerced port is a different machine;
//   * `local` is the one name a terminal without a remote target has, and it carries no port and no
//     user (a port on `local` would make the row look like something a client could connect to);
//   * `user` is optional — a profile may rely on the ssh config default — but when it is present it
//     must be a non-empty string. `''` is refused: an empty user in the ledger is the mutant this
//     module exists to keep impossible (it reads as "known to be nobody").
//
// Fail closed and say why: the refusal code is stable so a test (and a future client) can assert on
// it instead of on a message.

export const IDENTITY_CODES = Object.freeze({
  ok: 'ok',
  host_missing: 'host_missing',
  host_invalid: 'host_invalid',
  port_invalid: 'port_invalid',
  port_on_local: 'port_on_local',
  user_invalid: 'user_invalid',
})

export const LOCAL_HOST = 'local'
export const MAX_HOST_LENGTH = 200
export const MAX_USER_LENGTH = 64

const nonempty = value => typeof value === 'string' && value.trim().length > 0
/**
 * Absent is `undefined`/`null` and nothing else. An empty string is a *present* value that names
 * nothing, so it is refused rather than skipped: `port: ''` is exactly the mutant S17/S25 names, and
 * treating it as "no port" is how an unreadable identity used to reach the ledger.
 */
const isAbsent = value => value === undefined || value === null

/**
 * Validate + normalise one tab identity.
 * @param {{host?: any, port?: any, user?: any}} input
 * @returns {{ok: boolean, code: string, host: string, port: number|null, user: string|null}}
 */
export function tabIdentity ({ host, port, user } = {}) {
  if (!nonempty(host)) {
    return { ok: false, code: IDENTITY_CODES.host_missing, host: '', port: null, user: null }
  }
  const name = host.trim()
  if (name.length > MAX_HOST_LENGTH) {
    return { ok: false, code: IDENTITY_CODES.host_invalid, host: name, port: null, user: null }
  }
  const isLocal = name === LOCAL_HOST
  if (isLocal && !isAbsent(port)) {
    return { ok: false, code: IDENTITY_CODES.port_on_local, host: name, port: null, user: null }
  }
  let resolvedPort = null
  if (!isLocal && !isAbsent(port)) {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return { ok: false, code: IDENTITY_CODES.port_invalid, host: name, port: null, user: null }
    }
    resolvedPort = port
  }
  let resolvedUser = null
  if (!isAbsent(user)) {
    if (typeof user !== 'string' || user.trim().length === 0 || user.trim().length > MAX_USER_LENGTH) {
      return { ok: false, code: IDENTITY_CODES.user_invalid, host: name, port: resolvedPort, user: null }
    }
    resolvedUser = user.trim()
  }
  if (isLocal && resolvedUser !== null) {
    // A local shell has no login on it; a user would name a machine that is not there.
    return { ok: false, code: IDENTITY_CODES.user_invalid, host: name, port: null, user: null }
  }
  return { ok: true, code: IDENTITY_CODES.ok, host: name, port: resolvedPort, user: resolvedUser }
}

/**
 * The ledger row for an identity: `port`/`user` are written only when they exist, so a local row is
 * byte-identical to what contract v2 produced (`{tab_id, session_id, host, first_seen, last_seen}`)
 * and no existing reader has to learn a new null.
 */
export function identityFields (identity) {
  const fields = {}
  if (Number.isSafeInteger(identity?.port) && identity.port > 0) fields.port = identity.port
  if (nonempty(identity?.user)) fields.user = identity.user.trim()
  return fields
}

/** `host:port[:user]`, the exact string the allowlist compares and an operator reads. */
export function describeIdentity ({ host, port, user } = {}) {
  const name = nonempty(host) ? host.trim() : ''
  if (name.length === 0) return ''
  if (name === LOCAL_HOST) return LOCAL_HOST
  const portText = Number.isSafeInteger(port) && port > 0 ? `:${port}` : ''
  const userText = nonempty(user) ? `:${String(user).trim()}` : ''
  return `${name}${portText}${userText}`
}

/**
 * A later registration that omits a field must not erase what the row already knew: the app has a
 * 60-poll repair registration and an allowlist-save refresh, and a host-only body used to replace
 * the whole row (that is how port/user would quietly disappear after five minutes of idling).
 *
 * A *different* host is a different machine, so its old port/user are dropped rather than carried.
 */
export function mergeIdentity (previous, next) {
  const fresh = tabIdentity(next)
  if (!fresh.ok) return fresh
  if (fresh.host === LOCAL_HOST) return fresh
  if (previous === null || typeof previous !== 'object' || previous.host !== fresh.host) return fresh
  const inherited = (value, from) => (value === null && Number.isSafeInteger(from) && from > 0 ? from : value)
  const inheritedUser = (value, from) => (value === null && nonempty(from) ? from.trim() : value)
  return {
    ...fresh,
    port: inherited(fresh.port, previous.port),
    user: inheritedUser(fresh.user, previous.user),
  }
}
