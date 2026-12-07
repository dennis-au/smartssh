// contract: v62
// tabTarget.mjs — which machine a terminal tab actually is.
//
// Agent command path, 2026-12-04. `/v1/tabs` showed the operator's active tab as `host: local`
// while he was SSH'd into the target, so the allowlist (which compares `host:port[:user]`) could
// never match and Hermes could never send a command to the tab he was using. The rule is simple and
// is the whole module:
//
//   * an SSH tab reports the real target — host, port and user taken from the profile it opened,
//     then from the live session's profile (the same values, but a restored/multiplexed tab can
//     carry the profile on the session before the tab's own field is populated);
//   * a local shell tab is `local` — a name the allowlist can list explicitly — and has no port.
//
// Port defaults to the SSH default (22) only for a real host; `local` never has a port, because a
// port would make the ledger entry look like a target someone could connect to.
import { DEFAULT_SSH_PORT, normalizePort } from './allowlist.mjs'
import { LOCAL_HOST } from './tabIdentity.mjs'

export { LOCAL_HOST }

const nonempty = value => typeof value === 'string' && value.trim().length > 0

function portOf (value) {
  if (value === undefined || value === null || value === '') return DEFAULT_SSH_PORT
  return normalizePort(value)
}

function userOf (value) {
  if (value === undefined || value === null) return null
  const trimmed = String(value).trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * The target this tab is.
 *
 * Sources are tried in order and a source with no usable host is skipped, so a tab whose profile
 * field is not filled yet (a restored tab, a multiplexed session) still reports the real machine
 * instead of falling back to `local`.
 * @param {{profile?: any, session?: any, fallback?: string}} input
 * @returns {{host: string, port: number|null, user: string|null}}
 */
export function tabTarget ({ profile, session, fallback = LOCAL_HOST } = {}) {
  const candidates = [profile?.options, session?.profile?.options, session?.options]
  for (const options of candidates) {
    if (options === null || typeof options !== 'object') continue
    if (!nonempty(options.host)) continue
    const port = portOf(options.port)
    if (port === null) continue // an unreadable port must not become 22 by accident
    return { host: options.host.trim(), port, user: userOf(options.user) }
  }
  return { host: fallback, port: null, user: null }
}

/**
 * The tab-ledger entry for a target. `host` is what `/v1/tabs` reports (and what the acceptance
 * card reads); `port`/`user` travel with it so the registration names the real target, and a
 * local shell registers neither.
 *
 * A real host without a port registers the SSH default rather than `null`: the ledger's identity is
 * `host:port[:user]`, and a row with no port is the half-identity S17/S25 caught. A local shell is
 * the one row that legitimately has neither.
 */
export function registrationFor (target) {
  const host = nonempty(target?.host) ? target.host.trim() : LOCAL_HOST
  const port = host === LOCAL_HOST
    ? null
    : (Number.isSafeInteger(target?.port) && target.port > 0 ? target.port : DEFAULT_SSH_PORT)
  const user = host === LOCAL_HOST ? null : (nonempty(target?.user) ? target.user.trim() : null)
  return { host, port, user }
}

/** `host:port[:user]`, or `local`. Used in a log line or a rejection notice. */
export function describeTabTarget (target) {
  const reg = registrationFor(target)
  if (reg.port === null) return reg.host
  return `${reg.host}:${reg.port}${reg.user ? `:${reg.user}` : ''}`
}
