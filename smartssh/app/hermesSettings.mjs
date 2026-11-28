// contract: v59
// hermesSettings.mjs — where the app remembers the operator's Hermes connection choice.
//
// Two files, and the split is the whole security design:
//
//   <config>/hermes-connection.json   {"profile": "<name>", "relay_url": "http://127.0.0.1:8791"}
//   <config>/hermes-relay-token       0600, the bearer token and nothing else
//
// The token is **never** in the JSON, never in a returned enumerable field, never in a message and
// never in a log line. `readHermesSettings()` puts it on a non-enumerable property (so an accidental
// `JSON.stringify(settings)` cannot serialise it) and `describeSettings()` is the only shape the UI
// and the logs are allowed to print.
//
// The settings file is the persistence the card asks for: write → read → same values, and a restart
// of the app re-reads the same file, so the choice survives. A missing, unreadable or malformed file
// is **not** an error: it resolves to "nothing selected", which is exactly the fail-closed state
// (no profile ⇒ no relay traffic, with a readable reason).
//
// The mode policy is imported from `smartssh/hermes/profiles.mjs` on purpose: POSIX 0600 is the rule
// on Linux/macOS, NTFS has no POSIX mode bits (Node reports a synthetic 0666), and two copies of
// that rule would drift.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CODES, describeConnection, normalizeRelayUrl, resolveSelection, statusMessage } from '../core/hermesConnection.mjs'
import { defaultConfigDir, modePolicy, readTokenFile } from '../hermes/profiles.mjs'

export const SETTINGS_FILE = 'hermes-connection.json'
export const TOKEN_FILE = 'hermes-relay-token'
const FILE_MODE = 0o600

/** A rejected write, with a stable code the UI can switch on. */
export class HermesSettingsError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'HermesSettingsError'
    this.code = code
  }
}

export function hermesSettingsDir ({ env = process.env } = {}) {
  return defaultConfigDir(env)
}

export function settingsPath ({ dir, env = process.env } = {}) {
  return join(dir ?? hermesSettingsDir({ env }), SETTINGS_FILE)
}

export function tokenPath ({ dir, env = process.env } = {}) {
  return join(dir ?? hermesSettingsDir({ env }), TOKEN_FILE)
}

function readToken ({ dir, env, platform }) {
  const path = tokenPath({ dir, env })
  if (!existsSync(path)) return { token: '', hasToken: false }
  try {
    return { token: readTokenFile(path, { platform }), hasToken: true }
  } catch {
    // A 0644 or malformed token file is not "no token": it is a token the app refuses to use, and
    // the caller has to say so instead of pointing at a connection that will 401 anyway.
    return { token: '', hasToken: false, refused: true, path }
  }
}

/**
 * Read the saved selection. Never throws: a missing file, bad JSON or an unreadable token resolves
 * to the fail-closed "nothing selected" state, because a settings file the app cannot trust must not
 * turn into a connection anyway.
 * @returns {{profile: string, relayUrl: string, hasToken: boolean, configured: boolean,
 *            code: string, message: string, token: string, settingsFile: string, tokenFile: string}}
 */
export function readHermesSettings ({ dir, env = process.env, platform = process.platform } = {}) {
  const settingsFile = settingsPath({ dir, env })
  const tokenFile = tokenPath({ dir, env })
  let profile = ''
  let relayUrl = ''
  let code = CODES.profile_missing
  let message = statusMessage(CODES.profile_missing)
  if (existsSync(settingsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsFile, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.profile === 'string') profile = parsed.profile
        if (typeof parsed.relay_url === 'string') relayUrl = parsed.relay_url
      }
    } catch {
      message = `${settingsFile} 不是可讀的 JSON：Hermes 連線維持停用，請在設定頁重新儲存。`
    }
  }
  const tokenState = readToken({ dir, env, platform })
  const selection = resolveSelection({ profile, relayUrl, hasToken: tokenState.hasToken })
  code = selection.code
  message = selection.message
  if (tokenState.refused && selection.code === CODES.token_missing) {
    message = `relay token 檔 ${tokenState.path} 存在但不可用（不是 0600 一般檔案或內容不合法）：已拒絕使用，請重新輸入 token。`
  }
  const result = {
    profile: selection.profile,
    relayUrl: selection.relayUrl || relayUrl.trim(),
    hasToken: tokenState.hasToken,
    configured: selection.configured,
    code,
    message,
    settingsFile,
    tokenFile,
  }
  Object.defineProperty(result, 'token', {
    value: selection.configured ? tokenState.token : '',
    enumerable: false,
    writable: false,
    configurable: true,
  })
  return result
}

/**
 * Persist a selection. Validation happens **before** anything is written, so an invalid profile name
 * or a non-http endpoint can never reach the disk (and therefore can never be read back as if it were
 * acceptable). An empty `token` keeps the token already on disk; a non-empty one replaces it.
 */
export function writeHermesSettings ({ dir, env = process.env, platform = process.platform, profile, relayUrl, token } = {}) {
  const endpoint = normalizeRelayUrl(relayUrl)
  if (!endpoint.ok) throw new HermesSettingsError(endpoint.code, endpoint.message)
  const tokenText = typeof token === 'string' ? token : ''
  const existing = readToken({ dir, env, platform })
  const willHaveToken = tokenText.trim().length > 0 || existing.hasToken
  const selection = resolveSelection({ profile, relayUrl: endpoint.relayUrl, hasToken: willHaveToken })
  if (!selection.configured) throw new HermesSettingsError(selection.code, selection.message)
  if (/[^\x21-\x7e]/.test(tokenText.trim())) {
    throw new HermesSettingsError(CODES.token_missing,
      'token 只可以是單一 printable ASCII 字串（不可有空白或換行）：沒有儲存任何東西，請重新輸入。')
  }

  const target = dir ?? hermesSettingsDir({ env })
  mkdirSync(target, { recursive: true, mode: 0o700 })
  const settingsFile = settingsPath({ dir: target, env })
  writeFileSync(settingsFile, JSON.stringify({ profile: selection.profile, relay_url: selection.relayUrl }, null, 2) + '\n', { mode: FILE_MODE })
  chmodSync(settingsFile, FILE_MODE)

  if (tokenText.trim().length > 0) {
    const file = tokenPath({ dir: target, env })
    writeFileSync(file, tokenText.trim(), { mode: FILE_MODE })
    chmodSync(file, FILE_MODE)
  }
  return readHermesSettings({ dir: target, env, platform })
}

/** Forget only the token; the profile choice stays. Used by "清除 token". */
export function clearHermesToken ({ dir, env = process.env, platform = process.platform } = {}) {
  const file = tokenPath({ dir, env })
  if (existsSync(file)) rmSync(file, { force: true })
  return readHermesSettings({ dir, env, platform })
}

/**
 * Relay overrides for `createRelayBridgeFromEnv`, built from the saved selection.
 *
 * The saved choice wins when it is complete. When it is not complete this returns `{}` — not empty
 * strings — so the explicit `SMARTSSH_RELAY_URL`/`RELAY_TOKEN` switches keep working for headless and
 * CI runs. Passing `{baseUrl: ''}` would silently disable those, which is the opposite of fail-closed:
 * the operator would see a configured environment ignored with no message anywhere.
 */
export function relayOverrideFromSettings ({ settings = readHermesSettings() } = {}) {
  if (settings?.configured !== true) return {}
  return { baseUrl: settings.relayUrl, token: settings.token }
}

/**
 * The only shape settings may be printed or published in: no token, no header, no file contents.
 * `token_file_mode` is the on-disk mode so a wrong permission is visible instead of assumed.
 */
export function describeSettings (settings = {}) {
  const tokenFile = String(settings.tokenFile ?? '')
  let mode = null
  try {
    mode = existsSync(tokenFile) ? (statSync(tokenFile).mode & 0o777).toString(8) : null
  } catch { mode = null }
  return {
    ...describeConnection({ profile: settings.profile, relayUrl: settings.relayUrl, token: settings.token }),
    configured: settings.configured === true,
    code: String(settings.code ?? ''),
    token_file_mode: mode,
    mode_policy: modePolicy(process.platform).enforced ? 'posix' : 'windows-acl',
  }
}
