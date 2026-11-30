// contract: v60
// relaySupervisor.mjs — the one place a lost relay connection is noticed and repaired.
//
// UAT v1.0.256 I1: when the relay restarted, its in-memory store was empty but the app kept
// typing into a tab nobody could see. 293 s later the tab still had not re-registered; the user had
// to restart the app. I2 is the same fact from the relay's side: `GET /v1/tabs` = {"tabs":[]}.
//
// This module owns the whole recovery loop:
//
//   connect()  -> register the tab, then push its context once   (the reconnect *is* the repair)
//   probe()    -> a heartbeat (heartbeat.mjs), every beatMs
//   failure    -> offline, then retry with exponential backoff 1s -> 2s -> 4s -> 8s, capped at 15s
//   success    -> online, backoff reset
//
// Rules that exist because a retry loop can do real damage:
//   * No crash: every failure is caught and turned into a state transition. A rejected promise
//     from `connect()`/`probe()` is data, never an unhandled rejection.
//   * No log flood: `onEvent` fires once per *transition* and once per *attempt*. A state that
//     does not change emits nothing, so a relay that is down for an hour produces one `offline`
//     line per attempt instead of one per 4 s beat.
//   * No double attempt: `inFlight` guards the timer, so a slow connect cannot start a second one.
//   * A permanent failure is retried too (401 included). The documented remedy for a bad token is
//     to fix the token; without a retry that fix needs an app restart, which is the bug being fixed.
import { DEFAULT_HEARTBEAT_MS } from './heartbeat.mjs'

/** The spec's ladder: 1s, 2s, 4s, 8s, then the cap. Exported so a test can pin the numbers. */
export const RETRY_BACKOFF_MS = Object.freeze([1000, 2000, 4000, 8000])
export const RETRY_CAP_MS = 15000
/** How long a single connect()/probe() may take before it counts as a failed attempt. */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 5000

/**
 * Is this failure worth reconnecting for? A dropped socket, a timeout, a 5xx and a relay that
 * answers `internal_error`/`unavailable` are all "try again". A 4xx that is not a token problem is
 * still retried — the ladder is capped, so the cost of being wrong is one request per 15 s.
 */
export function isTransientRelayError (error) {
  const code = error?.code
  if (code === 'network' || code === 'timeout' || code === 'internal_error' || code === 'unavailable') return true
  if (code === 'not_found') return true // the relay forgot this tab: re-registering is the repair
  const status = error?.status
  return Number.isSafeInteger(status) && status >= 400
}

/** The offline chip's cause, from the same error the retry decision used. */
export function causeForRelayError (error) {
  const code = error?.code
  if (code === 'relay_token_invalid') return 'token'
  if (code === 'network' || code === 'timeout') return 'network'
  const status = error?.status
  if (status === 401) return 'token'
  return 'network'
}

/**
 * The delay before attempt number `attempt` (1-based). Past the ladder it stays at the cap, so a
 * long outage costs one request per cap interval rather than an unbounded wait.
 */
export function backoffFor (attempt, { backoff = RETRY_BACKOFF_MS, cap = RETRY_CAP_MS } = {}) {
  const ladder = Array.isArray(backoff) && backoff.length ? backoff : RETRY_BACKOFF_MS
  const index = Math.min(Math.max(0, Math.trunc(attempt) - 1), ladder.length - 1)
  const delay = Number(ladder[index]) || 0
  return Math.min(Number(cap) || RETRY_CAP_MS, Math.max(0, delay))
}

/**
 * @param {object} options
 * @param {() => Promise<any>} options.connect  register the tab and push its context once
 * @param {() => Promise<any>} [options.probe]  liveness tick (a heartbeat); failure means offline
 * @param {number} [options.beatMs]             probe interval, default 4 s (contract: <= 5 s)
 * @param {number[]} [options.backoff]
 * @param {number} [options.cap]
 * @param {() => number} [options.clock]
 * @param {(handler: () => any, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 * @param {(event: object) => void} [options.onEvent]
 */
export function createRelaySupervisor ({
  connect, probe, beatMs = DEFAULT_HEARTBEAT_MS, backoff = RETRY_BACKOFF_MS, cap = RETRY_CAP_MS,
  clock = Date.now, setTimer = (handler, ms) => setTimeout(handler, ms),
  clearTimer = handle => clearTimeout(handle), onEvent,
} = {}) {
  if (typeof connect !== 'function') throw new Error('createRelaySupervisor requires a connect() action')

  let state = 'connecting'
  let attempts = 0
  let connects = 0
  let probeFailures = 0
  let retryTimer = null
  let beatTimer = null
  let inFlight = false
  let stopped = false

  function emit (event) {
    try { onEvent?.({ ...event, state, attempts }) } catch { /* observers must not break recovery */ }
  }

  /** One event per real transition — this is what keeps a dead relay out of the log. */
  function setState (next, detail = {}) {
    if (state === next) return false
    state = next
    emit({ type: 'state', state: next, ...detail })
    return true
  }

  function clearRetry () {
    if (retryTimer !== null) {
      clearTimer(retryTimer)
      retryTimer = null
    }
  }

  function clearBeat () {
    if (beatTimer !== null) {
      clearTimer(beatTimer)
      beatTimer = null
    }
  }

  function scheduleRetry () {
    if (stopped) return
    clearRetry()
    const delay = backoffFor(attempts, { backoff, cap })
    retryTimer = setTimer(() => {
      retryTimer = null
      return attempt()
    }, delay)
    return delay
  }

  function scheduleBeat () {
    if (stopped || typeof probe !== 'function') return
    clearBeat()
    beatTimer = setTimer(() => {
      beatTimer = null
      const run = beat()
      scheduleBeat()
      return run
    }, beatMs)
  }

  async function beat () {
    if (stopped || inFlight) return null
    inFlight = true
    try {
      await probe()
      probeFailures = 0
      return true
    } catch (error) {
      probeFailures++
      // A failed beat means the tab is invisible to the relay: repair by re-registering.
      emit({ type: 'probe_failed', code: typeof error?.code === 'string' ? error.code : 'internal_error' })
      setState('offline', { cause: causeForRelayError(error) })
      clearBeat()
      // The repair attempt below is the ladder's first step (1 s); `attempt()` counts from there.
      scheduleRetry()
      return false
    } finally {
      inFlight = false
    }
  }

  /** One (re)connect. Called on start, on every retry, and after a failed beat. */
  async function attempt () {
    if (stopped || inFlight) return null
    inFlight = true
    clearRetry()
    try {
      const value = await connect()
      connects++
      attempts = 0
      probeFailures = 0
      setState('online', { connects })
      emit({ type: 'connected', connects })
      scheduleBeat()
      return value
    } catch (error) {
      attempts++
      const delay = scheduleRetry()
      setState('offline', { cause: causeForRelayError(error), delay })
      emit({ type: 'retry', attempt: attempts, delay, code: typeof error?.code === 'string' ? error.code : 'internal_error' })
      return null
    } finally {
      inFlight = false
    }
  }

  return {
    /** Connect once, then keep the connection alive. Idempotent. */
    start () {
      if (stopped) return
      void attempt()
    },
    /** Force a repair now (e.g. a bar action reported the relay is gone). */
    repair () {
      if (stopped) return null
      attempts = Math.max(1, attempts)
      return attempt()
    },
    /** A failure seen elsewhere (inbox poll, dispatch) that the supervisor should act on. */
    noteFailure (error) {
      if (stopped || !isTransientRelayError(error)) return false
      emit({ type: 'external_failure', code: typeof error?.code === 'string' ? error.code : 'internal_error' })
      setState('offline', { cause: causeForRelayError(error) })
      if (inFlight || retryTimer !== null) return true
      attempts = Math.max(1, attempts)
      scheduleRetry()
      return true
    },
    stop () {
      stopped = true
      clearRetry()
      clearBeat()
    },
    get state () { return state },
    get online () { return state === 'online' },
    get attempts () { return attempts },
    get connects () { return connects },
    get probeFailures () { return probeFailures },
    /** Safe snapshot for the UI chip and for diagnostics: no token, no URLs. */
    summary: () => ({ state, attempts, connects, probeFailures, at: clock() }),
  }
}
