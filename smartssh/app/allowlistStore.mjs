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
