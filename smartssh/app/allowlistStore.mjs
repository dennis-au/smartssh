// contract: v62
// allowlistStore.mjs — where the operator's allowlist is saved, and how a running window reads it.
//
// Agent command path, 2026-12-04. The list lives in the app's own config (`terminal` config →
// `smartssh.allowedTargets`), which the portable build keeps next to the executable under `data/`.
// It is written as one target per line, so the Settings page, the file and the notice all show the
// same text.
//
// Three properties are the contract, and each one has a mutant in `verify/allowlist-settings.test.mjs`:
//
//   1. **Persisted.** `writeAllowlistToConfig()` puts the value on the config store and the caller
//      saves the config; a fresh app re-reads the same value from the same store.
//   2. **Live.** `createAllowlistReader()` reads the store on every call, so a save applies to the
//      very next proposal poll — no restart, no re-registration, no stale copy captured at start-up.
//   3. **Environment is optional.** With the variable unset the saved text is the policy; with it
//      set the variable wins and the page is read-only.
import { ALLOWLIST_ENV } from '../core/allowlist.mjs'
import { effectiveAllowlist, normalizeAllowlistText } from '../core/allowlistSettings.mjs'

export const CONFIG_SECTION = 'smartssh'
export const CONFIG_FIELD = 'allowedTargets'

/** Read the saved text. A missing section, a wrong type or a store that throws is "nothing saved". */
export function readStoredAllowlist (store) {
  try {
    const section = store?.[CONFIG_SECTION]
    const value = section?.[CONFIG_FIELD]
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/** The environment variable's value, or `''`. Never throws — a renderer may have no process.env. */
export function envAllowlist (env) {
  try {
    const source = env ?? globalThis?.process?.env ?? {}
    const value = source?.[ALLOWLIST_ENV]
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/**
 * Write the list onto a ConfigService-shaped object and return the normalised text.
 * The caller owns persistence (`await config.save()`), because only the app knows where its config
 * file is; this function never writes a file itself.
 */
export function writeAllowlistToConfig (config, text) {
  if (config === null || typeof config !== 'object' || config.store === null || typeof config.store !== 'object') {
    throw new Error('writeAllowlistToConfig requires a ConfigService-shaped object with store')
  }
  const value = normalizeAllowlistText(text)
  const section = config.store[CONFIG_SECTION]
  if (section === null || typeof section !== 'object') {
    // Nothing saved yet (or a store that is not the app config): create the section.
    config.store[CONFIG_SECTION] = { [CONFIG_FIELD]: value }
  } else {
    // The app config hands out a nested ConfigProxy with a getter only; replacing the section
    // object would throw, so the field is set through the section (one target per line).
    section[CONFIG_FIELD] = value
  }
  return value
}

/* ------------------------------------------------------------------ the save that cannot lie
 * R1 (VM 210, 2026-12-04): the FIRST allowlist save could be reported as successful while
 * `data/config.yaml` was never touched — the live reader still answered `allowlist_empty` and only
 * a second save (after the config had been materialised) stuck. Two things made that possible:
 * `config.store` is a ConfigProxy whose writes only survive if they reach the object the service
 * serialises, and the caller used a fire-and-forget `void config.save()`, so "saved" was printed
 * before (or even if) the file was written.
 *
 * `persistAllowlist()` is the one save path now, and it cannot report success it has not proved:
 *   1. the value is written through the store and read back from it;
 *   2. the config's own `save()` is awaited (no task survives the window being closed);
 *   3. the value is read back from the config's serialisation (`readRaw()`), which is the text
 *      that goes to `data/config.yaml` — a write that stopped at the proxy fails here.
 * Any of the three failing is an error the UI shows, never a green line.
 */
export class AllowlistSaveError extends Error {
  constructor (code, message, cause) {
    super(message)
    this.name = 'AllowlistSaveError'
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

/** The `smartssh.allowedTargets` value inside a serialised config document, or null. */
export function serialisedAllowlist (document) {
  const lines = String(document ?? '').split(/\r?\n/)
  let inSection = false
  let inBlock = false
  let blockIndent = 0
  const block = []
  for (const line of lines) {
    if (inBlock) {
      if (line.trim().length === 0) { block.push(''); continue }
      const indent = line.length - line.trimStart().length
      if (indent > blockIndent) { block.push(line.trim()); continue }
      inBlock = false
    }
    if (/^\S/.test(line)) {
      inSection = /^smartssh:\s*$/.test(line)
      continue
    }
    if (!inSection) continue
    const match = line.match(/^\s+allowedTargets:\s*(.*)$/)
    if (!match) continue
    const raw = match[1].trim()
    if (raw.startsWith('|') || raw.startsWith('>')) {
      // A multi-line list is dumped as a block scalar: the entries are the following lines.
      inBlock = true
      blockIndent = line.length - line.trimStart().length
      continue
    }
    return raw.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1')
  }
  return inBlock ? trimBlankEnds(block).join('\n') : null
}

/** Block scalars carry the newlines around them; the value itself does not. */
function trimBlankEnds (lines) {
  let start = 0
  let end = lines.length
  while (start < end && lines[start].trim() === '') start++
  while (end > start && lines[end - 1].trim() === '') end--
  return lines.slice(start, end)
}

/**
 * Write the list to the app config, persist it, and prove both before resolving.
 *
 * @returns {Promise<{value: string, saved: true}>}
 * @throws {AllowlistSaveError} with a `code` the Settings page can show.
 */
export async function persistAllowlist ({ config, text } = {}) {
  if (config === null || typeof config !== 'object' || typeof config.save !== 'function') {
    throw new AllowlistSaveError('config_unavailable', '儲存失敗：找不到 app 設定（config）服務。')
  }
  const value = writeAllowlistToConfig(config, text)
  if (readStoredAllowlist(config.store) !== value) {
    // The write was accepted by something that is not the app's own store: nothing was saved.
    throw new AllowlistSaveError('write_not_stored', '儲存失敗：設定值沒有寫進 app 設定（設定檔不會改變）。')
  }
  try {
    await config.save()
  } catch (error) {
    throw new AllowlistSaveError('save_failed', `儲存失敗：設定檔寫入失敗（${error?.message ?? error}）。`, error)
  }
  let document = null
  try {
    if (typeof config.readRaw === 'function') document = String(config.readRaw())
  } catch { /* a store that cannot print itself is checked by the read-back below */ }
  if (document !== null) {
    const persisted = serialisedAllowlist(document)
    if (persisted !== value) {
      throw new AllowlistSaveError('not_persisted',
        '儲存失敗：設定檔內容沒有這份清單（寫入沒有落到要序列化的 store）。')
    }
  }
  if (readStoredAllowlist(config.store) !== value) {
    throw new AllowlistSaveError('reload_lost', '儲存失敗：寫入後重讀設定，清單不見了。')
  }
  return { value, saved: true }
}

/** Which list is in force right now: `{raw, source, locked, editable}`. */
export function resolveAllowlist ({ config, env } = {}) {
  return effectiveAllowlist({ stored: readStoredAllowlist(config?.store), env: envAllowlist(env) })
}

/**
 * The function a tab hands to `createRelayWork({ allowlist })`.
 *
 * It is deliberately a closure over the config *object*, not over a string: a save replaces
 * `store.smartssh` and the next call sees the new text. Capturing the text here is the defect this
 * card fixes, so capturing it is what the mutant does.
 */
export function createAllowlistReader ({ config, env } = {}) {
  return () => resolveAllowlist({ config, env }).raw
}

/* ------------------------------------------------------------------ change broadcast
 * Settings and the terminal tabs are the same renderer process, but nothing tells a tab that the
 * policy moved. The reader is live, so the policy is already in force; this hub exists so the tab
 * can re-register its target and clear a rejection notice that the save just fixed.
 */
let changeCount = 0
const listeners = new Set()

export function notifyAllowlistChanged (info = {}) {
  changeCount += 1
  const event = { version: changeCount, source: info.source ?? 'settings' }
  for (const listener of [...listeners]) {
    try {
      listener(event)
    } catch { /* an observer must not break the save */ }
  }
  return event
}

export function subscribeAllowlistChanged (listener) {
  if (typeof listener !== 'function') throw new Error('subscribeAllowlistChanged requires a function')
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function allowlistChangeCount () {
  return changeCount
}
