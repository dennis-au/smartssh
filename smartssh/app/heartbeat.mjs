// contract: v60
// heartbeat.mjs — the periodic liveness tick a registered tab owes the relay.
//
// UAT v1.0.256 F1: `last_seen` only moved when the tab produced output, so a tab sitting idle at
// a prompt looked identical to a tab whose app had died. Hermes could not tell 「閒置」 from 「已死」.
// This module is the missing signal: once a tab is registered it beats every <= 5 s whether or not
// a single byte arrived.
//
// Deliberate properties:
//   * A beat carries `{tab_id, session_id, line_count, at}` and nothing else. It is evidence of
//     life, never a context push: the relay's heartbeat route touches `last_seen` only, so a beat
//     can never move `line_count` or reset a `range` (heartbeat-idle.test.mjs asserts both).
//   * One beat in flight at a time. A slow relay makes the tick skip, not queue: a heartbeat that
//     piles up is a heartbeat that lies about the present.
//   * A failed beat is reported once through `onEvent` and dropped. The terminal keeps painting;
//     the supervisor (relaySupervisor.mjs) decides whether to reconnect.
//   * `stop()` is idempotent and clears the timer, so a closed tab cannot beat.
export const DEFAULT_HEARTBEAT_MS = 4000

/** The contract's ceiling: a tab that has not beaten for this long is not "fresh". */
export const MAX_HEARTBEAT_MS = 5000

const read = value => (typeof value === 'function' ? value() : value)

function safeRead (reader, fallback) {
  try {
    const value = read(reader)
    return value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

/**
 * @param {object} options
 * @param {object} options.client       relay client with heartbeat()
 * @param {string|(() => string)} options.tabId
 * @param {string|(() => string)} options.sessionId
 * @param {number|(() => number)} [options.lineCount]  the tab's line counter, for the relay's log
 * @param {number} [options.intervalMs] must stay <= MAX_HEARTBEAT_MS
 * @param {() => number} [options.clock]
 * @param {(handler: () => any, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 * @param {(event: object) => void} [options.onEvent]
 */
export function createHeartbeat ({
  client, tabId, sessionId, lineCount, intervalMs = DEFAULT_HEARTBEAT_MS,
  clock = Date.now, setTimer = (handler, ms) => setTimeout(handler, ms),
  clearTimer = handle => clearTimeout(handle), onEvent,
} = {}) {
  if (typeof client?.heartbeat !== 'function') {
    throw new Error('createHeartbeat requires a client with heartbeat()')
  }
  const interval = Math.max(250, Math.min(MAX_HEARTBEAT_MS, Number(intervalMs) || DEFAULT_HEARTBEAT_MS))

  let timer = null
  let stopped = false
  let inFlight = false
  let beats = 0
  let failures = 0

  function emit (event) {
    try { onEvent?.(event) } catch { /* an observer must not break the beat */ }
  }

  /**
   * One beat. Resolves with the relay's answer; resolves null when the beat was skipped
   * (stopped, or one already in flight, or no tab id) and **rejects** when the relay refused or
   * could not be reached — the supervisor needs that rejection to decide to repair the connection.
   * The standalone `start()` loop swallows it after reporting it once through `onEvent`.
   */
  async function tick () {
    if (stopped || inFlight) return null
    const id = safeRead(tabId, '')
    if (typeof id !== 'string' || !id.trim()) return null
    inFlight = true
    const at = clock()
    try {
      const body = await client.heartbeat({
        tabId: id,
        sessionId: safeRead(sessionId, undefined),
        lineCount: safeRead(lineCount, undefined),
        at,
      })
      beats++
      emit({ type: 'beat', beats, at, lineCount: safeRead(lineCount, null), lastSeen: body?.last_seen ?? null })
      return body
    } catch (error) {
      failures++
      emit({ type: 'error', where: 'heartbeat', code: typeof error?.code === 'string' ? error.code : 'internal_error' })
      throw error instanceof Error ? error : new Error('heartbeat failed')
    } finally {
      inFlight = false
    }
  }

  function schedule () {
    if (stopped || timer !== null) return
    // The handler returns the tick's promise so a test can await a beat it just caused, and the
    // standalone loop swallows the rejection it already reported (never an unhandled rejection).
    timer = setTimer(() => {
      timer = null
      const beat = tick().catch(() => null)
      schedule()
      return beat
    }, interval)
  }

  return {
    /** Beat now, then every interval. */
    start () {
      if (stopped) return
      void tick().catch(() => null)
      schedule()
    },
    tick,
    stop () {
      stopped = true
      if (timer !== null) {
        clearTimer(timer)
        timer = null
      }
    },
    get intervalMs () { return interval },
    get beats () { return beats },
    get failures () { return failures },
    get running () { return timer !== null },
  }
}
