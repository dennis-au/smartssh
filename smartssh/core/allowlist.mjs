// contract: v59
// SmartSSH SSH-target allowlist — which hosts this copy of the app may connect to, and which
// targets a relay proposal may act on.
//
// One rule shapes every function in this file: **no entry means no target**. The switch is
// SMARTSSH_ALLOWED_TARGETS, a comma-separated list of `host:port[:user]` entries (`host` alone
// means port 22). An unset variable, an empty string, a string of commas and a list whose every
// entry failed to parse all behave the same way — deny — because a typo in a safety switch must
// never widen access. There is no allow-all default anywhere in this module.
//
// Matching is normalised, and the normalisation is deliberately narrow so that the policy stays
// explainable to the person who wrote the list:
//   - host compares case-insensitively, and `localhost` is the same host as `127.0.0.1`;
//   - a target without a port is port 22 (the SSH default), same as an entry without one;
//   - a user is compared exactly (Unix user names are case-sensitive) and is never inferred: an
//     entry that names a user (`host:22:root`) only covers that user, while an entry without a
//     user (`host:22`) covers any user of that host and port.
// Anything this module cannot parse is reported (`invalid`) instead of guessed at, so the UI can
// say why the target is refused rather than failing silently.

export const ALLOWLIST_ENV = 'SMARTSSH_ALLOWED_TARGETS'
export const DEFAULT_SSH_PORT = 22

/** Verdict codes. `allowed` is the only one a caller may treat as permission. */
export const ALLOW = 'allowed'
export const DENY_EMPTY = 'allowlist_empty'
export const DENY_TARGET = 'target_not_allowed'
export const DENY_INVALID = 'invalid_target'

const MAX_PORT = 65535

/** Canonical host form used for every comparison. Empty means "not a host". */
export function normalizeHost (host) {
  if (typeof host !== 'string') return ''
  const trimmed = host.trim().toLowerCase()
  if (trimmed.length === 0) return ''
  // Loopback has two spellings and one meaning; anything else is compared as written.
  return trimmed === 'localhost' ? '127.0.0.1' : trimmed
}

/** Canonical port, or null when the value is not a usable TCP port. Missing means 22. */
export function normalizePort (port) {
  if (port === undefined || port === null) return DEFAULT_SSH_PORT
  const text = typeof port === 'number' ? String(port) : (typeof port === 'string' ? port.trim() : '')
  if (text.length === 0) return DEFAULT_SSH_PORT
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PORT) return null
  return value
}

/**
 * Normalise a target into `{host, port, user}` (user `null` when not stated).
 * @returns {{ok: true, target: {host: string, port: number, user: string|null}, detail: string}
 *          |{ok: false, target: null, detail: string}}
 */
export function normalizeTarget (target) {
  const host = normalizeHost(target?.host)
  if (!host) return { ok: false, target: null, detail: 'host_missing' }
  const port = normalizePort(target?.port)
  if (port === null) return { ok: false, target: null, detail: 'port_invalid' }
  let user = null
  if (target.user !== undefined && target.user !== null) {
    const text = String(target.user).trim()
    if (text.length > 0) user = text
  }
  return { ok: true, target: Object.freeze({ host, port, user }), detail: '' }
}

/**
 * Parse the raw switch value.
 *
 * Every entry that parses becomes `{host, port, user}`; every entry that does not is returned in
 * `invalid` with the reason, and never silently turns into a wildcard.
 * @returns {{raw: string, entries: Array<{host: string, port: number, user: string|null}>,
 *            invalid: Array<{entry: string, why: string}>}}
 */
export function parseAllowlist (raw) {
  const text = typeof raw === 'string' ? raw : ''
  const entries = []
  const invalid = []
  for (const chunk of text.split(',')) {
    const entry = chunk.trim()
    if (entry.length === 0) continue // a trailing or doubled comma grants nothing
    const parts = entry.split(':').map(part => part.trim())
    if (parts.length > 3) {
      // More than three fields means the entry (probably an unbracketed IPv6 literal) cannot be
      // read the way the format says; refuse to guess.
      invalid.push({ entry, why: 'format' })
      continue
    }
    const host = normalizeHost(parts[0])
    if (!host) {
      invalid.push({ entry, why: 'host' })
      continue
    }
    let port = DEFAULT_SSH_PORT
    if (parts.length >= 2) {
      port = normalizePort(parts[1])
      if (port === null) {
        invalid.push({ entry, why: 'port' })
        continue
      }
    }
    let user = null
    if (parts.length === 3) {
      if (parts[2].length === 0) {
        invalid.push({ entry, why: 'user' })
        continue
      }
      user = parts[2]
    }
    entries.push(Object.freeze({ host, port, user }))
  }
  return { raw: text, entries, invalid }
}

/** `user@host:port` — the form both the UI sentence and the relay reject reason use. */
export function describeTarget (target) {
  const host = target?.host ?? '?'
  const port = target?.port ?? DEFAULT_SSH_PORT
  const user = target?.user ? `${target.user}@` : ''
  return `${user}${host}:${port}`
}

/** The sentence the human reads. Always names the place to fix it, so the next step is obvious. */
export function allowlistMessage (reason, target, detail = '') {
  const asked = target ? describeTarget(target) : '（未提供目標）'
  const where = 'Settings → Hermes 連線 → 允許的目標'
  switch (reason) {
    case ALLOW:
      return `目標 ${asked} 在 SSH 目標白名單內。`
    case DENY_EMPTY:
      return `SSH 目標白名單是空的（${where} 未設定，且 ${ALLOWLIST_ENV} 未設定），為安全起見所有 SSH 目標一律拒絕；` +
        `請加入 ${asked}（格式 host:port[:user]）。`
    case DENY_INVALID:
      return `SSH 目標 ${asked} 無法解析（${detail}），已拒絕；請檢查 ${where}（或 ${ALLOWLIST_ENV}）。`
    case DENY_TARGET:
    default:
      return `目標 ${asked} 不在 SSH 目標白名單（${where}）內，已拒絕；請在該處加入它（或設定 ${ALLOWLIST_ENV}）。`
  }
}

/**
 * The one decision function: is `target` allowed by the raw switch value `raw`?
 *
 * Fail-closed by construction: an empty list, an all-invalid list and an unparsable target all
 * answer `allowed:false`. The caller gets a code, the normalised target and a sentence already fit
 * to show in the UI or put in a relay reject reason.
 * @param {string|undefined|null} raw   the value of SMARTSSH_ALLOWED_TARGETS
 * @param {{host?: string, port?: number|string, user?: string|null}} target
 * @returns {{allowed: boolean, reason: string, detail: string,
 *            target: {host: string, port: number, user: string|null}|null, message: string}}
 */
export function checkTarget (raw, target) {
  const asked = normalizeTarget(target)
  if (!asked.ok) {
    return {
      allowed: false, reason: DENY_INVALID, detail: asked.detail, target: null,
      message: allowlistMessage(DENY_INVALID, target && typeof target === 'object' ? target : null, asked.detail),
    }
  }
  const { entries } = parseAllowlist(raw)
  if (entries.length === 0) {
    return {
      allowed: false, reason: DENY_EMPTY, detail: 'allowlist_empty', target: asked.target,
      message: allowlistMessage(DENY_EMPTY, asked.target),
    }
  }
  const hit = entries.some(entry =>
    entry.host === asked.target.host &&
    entry.port === asked.target.port &&
    (entry.user === null || entry.user === asked.target.user))
  if (!hit) {
    return {
      allowed: false, reason: DENY_TARGET, detail: 'target_not_allowed', target: asked.target,
      message: allowlistMessage(DENY_TARGET, asked.target),
    }
  }
  return {
    allowed: true, reason: ALLOW, detail: '', target: asked.target,
    message: allowlistMessage(ALLOW, asked.target),
  }
}

/**
 * The same verdict as the string a relay reject must carry: `target_not_allowed` plus the target.
 * The code is a prefix, never a suffix, so a reader (and a `reason.includes()` assertion) sees it
 * whatever the target looks like — including the empty-allowlist case, where everything is a
 * target that is not allowed and the specific cause rides along as `(allowlist_empty)`.
 */
export function rejectReasonFor (verdict) {
  const asked = verdict?.target ? describeTarget(verdict.target) : 'unknown_target'
  const why = verdict?.reason === DENY_EMPTY ? ` (${DENY_EMPTY})`
    : (verdict?.reason === DENY_INVALID ? ` (${DENY_INVALID}${verdict?.detail ? `: ${verdict.detail}` : ''})` : '')
  return `${DENY_TARGET}: ${asked} not in ${ALLOWLIST_ENV}${why}`
}
