// contract: v61
// relayRewire.mjs — one place where a saved connection change actually rewires a running window.
//
// UAT v1.0.258, finding F1 (high): pressing 儲存 in Settings → 「Hermes 連線」 wrote the new relay URL
// to disk, turned the verdict chip green and listed the hosted profiles, but every terminal tab kept
// talking to the OLD relay until the app was restarted. The window said "connected" while the path
// was dead: `/v1/tabs` on the new relay stayed empty, `context.request` answered 404, prompt samples
// never grew and a proposal never mounted the bar.
//
// The contract of this module:
//
//   1. `apply()` is synchronous about the two things a stale client would otherwise keep doing:
//      it flips the state to `connecting` and emits `detach` BEFORE the new handshake starts, so the
//      old poll is stopped first and no tab can keep pushing to the relay the operator just left.
//   2. A handshake result is bound to its generation. A slow probe from an earlier save can never
//      attach a client after a newer save has superseded it.
//   3. The chip is derived from `state`, never from "a save happened": `connecting` is not success,
//      `error` carries the relay's own code (`token_invalid`, `relay_unreachable`, …).
//   4. The token travels on a NON-ENUMERABLE property of the config handed to `attach`, exactly like
//      `hermesSettings.mjs` and `relayBridge.mjs`, so an accidental `JSON.stringify` cannot leak it.
import { testConnection } from '../core/hermesConnection.mjs'

export const REWIRE_STATES = Object.freeze(['idle', 'connecting', 'online', 'error'])

const nonempty = value => typeof value === 'string' && value.trim().length > 0

/** The bare host (`smartssh.dentools.dev`) — an identity, never a credential. */
export function relayHost (relayUrl) {
  try {
    const url = new URL(String(relayUrl))
    return url.host
  } catch {
    return ''
  }
}

/**
 * The chip the operator reads, for both Settings and the tab. One function so the two cannot
 * disagree about whether the connection is up.
 *
 * `tone` is `connecting` | `online` | `offline` | `off`; only `online` is a success, and
 * `success: true` exists so a caller cannot pattern-match on a label.
 */
export function rewireChip ({ state = 'connecting', reason = '', relayUrl = '' } = {}) {
  const safe = REWIRE_STATES.includes(state) ? state : 'error'
  const host = relayHost(relayUrl)
  const where = host ? ` · ${host}` : ''
  if (safe === 'online') {
    return { state: 'online', tone: 'online', label: `連線：正常${where}`, message: '', success: true }
  }
  if (safe === 'idle') {
    return { state: 'idle', tone: 'off', label: '未設定 relay', message: '', success: false }
  }
  if (safe === 'connecting') {
    // Deliberately never green: the old client has been stopped and the new one has not answered yet.
    return { state: 'connecting', tone: 'connecting', label: `重連中…${where}`, message: '', success: false }
  }
  const why = nonempty(reason) ? reason : 'relay_unreachable'
  return {
    state: 'error', tone: 'offline', label: `連線失敗 · ${why}`, message: why, reason: why, success: false,
  }
}

/**
 * Does saving this form change the connection? A typed token is a change even when the URL is the
 * same (the field is write-only, so "an empty field" means "keep the stored one" and cannot be
 * compared). No change ⇒ nothing is torn down and the previous client keeps running.
 */
export function connectionChanged ({ previous = {}, relayUrl, token } = {}) {
  const nextUrl = String(relayUrl ?? '').trim()
  const previousUrl = String(previous?.relayUrl ?? '').trim()
  const typedToken = typeof token === 'string' && token.trim().length > 0
  return typedToken || nextUrl !== previousUrl
}

/** The status a successful save writes BEFORE the handshake lands — never `success`. */
export function savedRewireStatus ({ relayUrl, profile } = {}) {
  return {
    code: 'rewiring',
    tone: 'connecting',
    message: `已儲存：profile ${profile || '（未選擇）'} → ${relayUrl}；已停止舊連線，正在用新設定重連 relay（重連中）。`,
  }
}

/**
 * @param {object} options
 * @param {(input: {relayUrl: string, token: string, profile: string}) => Promise<{ok: boolean, code?: string, message?: string, tabs?: number}>} options.probe
 * @param {() => number} [options.now]
 */
export function createRelayRewireHub ({ probe, now = Date.now } = {}) {
  if (typeof probe !== 'function') throw new Error('createRelayRewireHub requires a probe()')

  let state = 'idle'
  let generation = 0
  let reason = ''
  let message = ''
  let baseUrl = ''
  let updatedAt = 0
  let inflight = null
  const listeners = new Set()

  function emit (event) {
    for (const listener of [...listeners]) {
      try { listener(event) } catch { /* an observer must not break the rewire */ }
    }
  }

  function current () {
    return { state, generation, reason, message, baseUrl, updatedAt }
  }

  function subscribe (listener) {
    if (typeof listener !== 'function') throw new Error('subscribeRelayRewire requires a function')
    listeners.add(listener)
    // A late subscriber (a tab opened mid-rewire) has to know where the connection stands now.
    try {
      listener({ type: 'state', ...current() })
    } catch { /* same rule as emit */ }
    return () => listeners.delete(listener)
  }

  /**
   * Save-time entry point. Returns the handshake promise (never rejects).
   * @param {{relayUrl: string, token?: string, profile?: string, reason?: string}} input
   */
  function apply ({ relayUrl, token = '', profile = '', reason: why = 'settings_save' } = {}) {
    generation += 1
    const gen = generation
    state = 'connecting'
    reason = ''
    message = ''
    baseUrl = String(relayUrl ?? '')
    updatedAt = now()

    const config = { baseUrl, profile, configured: true, cause: '' }
    Object.defineProperty(config, 'token', {
      value: typeof token === 'string' ? token : '', enumerable: false, writable: false,
    })

    emit({ type: 'state', state, generation: gen, reason, message, baseUrl, cause: why })
    // Order is the contract: the old client is stopped before the new one can register anything.
    emit({ type: 'detach', generation: gen, baseUrl, cause: why, config })

    inflight = (async () => {
      let result
      try {
        result = await probe({ relayUrl: baseUrl, token: config.token, profile })
      } catch (error) {
        result = {
          ok: false,
          code: 'relay_unreachable',
          message: typeof error?.message === 'string' ? error.message : 'probe failed',
        }
      }
      if (gen !== generation) {
        // A newer save owns the connection now; this answer describes a relay nobody is using.
        return { ok: false, superseded: true, generation: gen }
      }
      if (!result || result.ok !== true) {
        state = 'error'
        reason = String(result?.code ?? 'relay_unreachable')
        message = String(result?.message ?? '')
        updatedAt = now()
        emit({ type: 'state', state, generation: gen, reason, message, baseUrl })
        emit({ type: 'error', generation: gen, reason, message, baseUrl, config })
        return { ok: false, reason, generation: gen }
      }
      state = 'online'
      reason = ''
      message = ''
      updatedAt = now()
      emit({ type: 'state', state, generation: gen, reason, message, baseUrl, tabs: result.tabs ?? 0 })
      emit({ type: 'attach', generation: gen, config, tabs: result.tabs ?? 0 })
      return { ok: true, generation: gen, tabs: result.tabs ?? 0 }
    })()

    return inflight
  }

  /** Back to "nothing configured" (token cleared). Tabs are told to stop; no handshake is tried. */
  function disable ({ reason: why = 'token_cleared' } = {}) {
    generation += 1
    state = 'idle'
    reason = ''
    message = ''
    updatedAt = now()
    emit({ type: 'state', state, generation, reason, message, baseUrl, cause: why })
    emit({ type: 'detach', generation, baseUrl, cause: why, config: null })
    return current()
  }

  return {
    apply,
    disable,
    subscribe,
    current,
    get state () { return state },
    get generation () { return generation },
    ready: () => inflight,
  }
}

let sharedHub = null

/** The renderer-wide hub. Settings and every terminal tab are the same process, so one is enough. */
export function getSharedRelayRewireHub () {
  if (sharedHub === null) {
    sharedHub = createRelayRewireHub({
      probe: ({ relayUrl, token, profile }) => testConnection({ profile, relayUrl, token }),
    })
  }
  return sharedHub
}

export function applyRelayRewire (input) {
  return getSharedRelayRewireHub().apply(input)
}

export function disableRelayRewire (input) {
  return getSharedRelayRewireHub().disable(input)
}

export function subscribeRelayRewire (listener) {
  return getSharedRelayRewireHub().subscribe(listener)
}

export function sharedRelayRewireState () {
  return getSharedRelayRewireHub().current()
}
