// contract: v58
// profiles.mjs — which Hermes profile a SmartSSH relay call belongs to.
//
// The caller names the profile. There is no default profile and no built-in list of profiles: an
// empty/missing name is an error, never a fallback, because a fallback is how an SSH-capable task
// silently borrows another bot's authority.
//
// Everything a profile needs is resolved FRESH from disk on every call. No cache: a cache keyed on
// whatever the previous call happened to use is exactly where two profiles' relay endpoints and
// tokens get mixed.
//
// Layout (all files 0600, regular files, no symlinks):
//
//   ~/.config/smartssh/profiles/<profile>.json   {"relay_url": "http://127.0.0.1:8787",
//                                                 "token_file": "…/profiles/<profile>.token"}
//   ~/.config/smartssh/profiles/<profile>.token  the relay bearer token (default location)
//   ~/.config/smartssh/relay_token               fallback when the config names no token_file
//
// Transport is HTTP only. `ssh://` (and every non-http scheme) is refused with a readable error:
// Hermes ↔ SmartSSH never talks over SSH, and an ssh tunnel would make the relay look like
// loopback while in fact crossing a login shell.
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** A plain profile name. No separators, no dots-only, so `../x` can never escape the config dir. */
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0:0:0:0:0:0:0:1'])
const MAX_TOKEN_BYTES = 4096
const OWN_BITS = 0o077

/**
 * Can `st.mode` tell us whether a secret file is private?
 *
 * On POSIX, yes: `0600` is the rule and anything with group/other bits is refused.
 * On Windows, **no**: NTFS has no POSIX permission bits, Node synthesises `0666` for a readable
 * regular file, and `chmod` is a no-op. Enforcing the POSIX check there would refuse every correct
 * token file (measured: the Windows CI gate failed 3 suites exactly this way), so the mode check is
 * POSIX-only and the Windows guarantee is ACL inheritance from the user profile directory. Say that
 * out loud instead of pretending the check ran.
 */
export function modePolicy (platform = process.platform) {
  return platform === 'win32'
    ? { enforced: false, reason: 'win32 has no POSIX mode bits (Node reports a synthetic 0666); privacy comes from the ACLs inherited from the user profile directory' }
    : { enforced: true, reason: 'POSIX mode bits are authoritative: group/other access is refused' }
}

export class RelayConfigError extends Error {
  constructor (code, message, fields = {}) {
    super(message)
    this.name = 'RelayConfigError'
    this.code = code
    Object.assign(this, fields)
  }
}

/** `~/.config/smartssh`, or `SMARTSSH_CONFIG_DIR` (tests point this at a temp dir). */
export function defaultConfigDir (env = process.env) {
  const override = typeof env?.SMARTSSH_CONFIG_DIR === 'string' ? env.SMARTSSH_CONFIG_DIR.trim() : ''
  return override || join(homedir(), '.config', 'smartssh')
}

/** Path of a profile's config file — used in error messages so the fix is obvious. */
export function profileConfigPath (profile, env = process.env) {
  return join(defaultConfigDir(env), 'profiles', `${profile}.json`)
}

export function requireProfileName (profile) {
  if (typeof profile !== 'string' || profile.trim().length === 0) {
    throw new RelayConfigError(
      'profile_missing',
      'profile name is required: the caller must name the Hermes profile this relay call is for ' +
      '(for example "project-manager"). There is no default profile and this tool refuses to guess.',
    )
  }
  const name = profile.trim()
  if (!PROFILE_NAME.test(name)) {
    throw new RelayConfigError(
      'profile_invalid',
      `profile ${JSON.stringify(name)} is not a plain profile name: use letters, digits, dot, dash ` +
      'or underscore (no path separators), so a profile name can never reach outside the config dir.',
    )
  }
  return name
}

/**
 * Plain http is only acceptable for a loopback relay; anything else must be https. This is the
 * code-level half of "HTTP only, never SSH in between".
 */
function relayOrigin (raw) {
  let url
  try {
    url = new URL(String(raw))
  } catch {
    throw new RelayConfigError('relay_url_invalid', 'relay_url must be an absolute http(s) URL, ' +
      'for example "http://127.0.0.1:8787".')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RelayConfigError('relay_url_not_http',
      `relay_url uses ${url.protocol} — Hermes ↔ SmartSSH is HTTP only. Use http:// on loopback ` +
      'or https:// for a remote relay; ssh:// tunnels are not supported.')
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new RelayConfigError('relay_url_insecure',
      `relay_url ${url.origin} is plain http to a non-loopback host; use https:// for a remote relay.`)
  }
  if (url.username || url.password) {
    throw new RelayConfigError('relay_url_invalid', 'relay_url must not carry credentials in the URL; ' +
      'the bearer token comes from the 0600 token file and nowhere else.')
  }
  return url.origin
}

function privateFile (path, prefix, { platform = process.platform } = {}) {
  const label = prefix.replaceAll('_', ' ')
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    throw new RelayConfigError(`${prefix}_missing`, `${label} not found at ${path}.`, { path })
  }
  if (stat.isSymbolicLink()) {
    throw new RelayConfigError(`${prefix}_symlink`, `${label} at ${path} is a symlink; use a regular 0600 file.`, { path })
  }
  if (!stat.isFile()) {
    throw new RelayConfigError(`${prefix}_not_file`, `${label} at ${path} is not a regular file.`, { path })
  }
  if (modePolicy(platform).enforced && (stat.mode & OWN_BITS) !== 0) {
    throw new RelayConfigError(`${prefix}_permissions`,
      `${label} at ${path} is mode ${(stat.mode & 0o777).toString(8)}; it must be 0600 ` +
      `(run: chmod 600 ${path}).`, { path })
  }
  return stat
}

/**
 * Read a secret from a 0600 regular file. Exported because the relay launcher
 * (`serveRelay.mjs`) needs the same rule as the client: one 0600 implementation, not two.
 */
export function readTokenFile (path, { platform = process.platform } = {}) {
  privateFile(path, 'token', { platform })
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    throw new RelayConfigError('token_unreadable', `token file at ${path} could not be read.`, { path })
  }
  const token = raw.replace(/[\r\n]+$/, '')
  if (token.length === 0) {
    throw new RelayConfigError('token_empty', `token file at ${path} is empty.`, { path })
  }
  if (Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) {
    throw new RelayConfigError('token_malformed', `token file at ${path} is larger than ${MAX_TOKEN_BYTES} bytes.`, { path })
  }
  // A token with spaces or control characters cannot be a bearer token and would also corrupt the
  // Authorization header; refuse instead of sending something else.
  if (/[^\x21-\x7e]/.test(token)) {
    throw new RelayConfigError('token_malformed',
      `token file at ${path} contains whitespace or non-printable characters; the token must be one ` +
      'printable ASCII run with no trailing content.', { path })
  }
  return token
}

/**
 * Resolve one profile's relay endpoint + token from disk.
 * @returns {{profile: string, relayUrl: string, token: string, tokenFile: string, configFile: string}}
 * The returned object carries the token, so it must never be logged or serialised; use describe().
 */
export function readProfile ({ profile, env = process.env, platform = process.platform } = {}) {
  const name = requireProfileName(profile)
  const configFile = profileConfigPath(name, env)
  privateFile(configFile, 'profile_config', { platform })

  let config
  try {
    config = JSON.parse(readFileSync(configFile, 'utf8'))
  } catch {
    throw new RelayConfigError('profile_config_invalid', `profile config at ${configFile} is not valid JSON.`, { path: configFile })
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new RelayConfigError('profile_config_invalid', `profile config at ${configFile} must be a JSON object.`, { path: configFile })
  }
  if (typeof config.relay_url !== 'string' || config.relay_url.trim().length === 0) {
    throw new RelayConfigError('profile_config_invalid',
      `profile config at ${configFile} has no relay_url; add {"relay_url": "http://127.0.0.1:8787"}.`, { path: configFile })
  }
  const relayUrl = relayOrigin(config.relay_url.trim())

  let tokenFile
  if (typeof config.token_file === 'string' && config.token_file.trim().length > 0) {
    const declared = config.token_file.trim()
    tokenFile = isAbsolute(declared) ? declared : resolve(join(defaultConfigDir(env), 'profiles'), declared)
  } else {
    tokenFile = join(defaultConfigDir(env), 'relay_token')
  }

  return { profile: name, relayUrl, token: readTokenFile(tokenFile, { platform }), tokenFile, configFile }
}

/** Safe identity for logs, tool output and ADR examples: never the token, never a header. */
export function describe ({ profile, relayUrl, token, tokenFile, configFile } = {}) {
  return {
    profile: String(profile ?? ''),
    relay_url: String(relayUrl ?? ''),
    token_present: typeof token === 'string' && token.length > 0,
    token_file: String(tokenFile ?? ''),
    config_file: String(configFile ?? ''),
  }
}
