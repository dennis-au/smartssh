// contract: v59
import { MAX_LINES } from '../core/pushPayload.mjs'

/**
 * How long the pusher waits after a chunk before it pushes. Output arrives in bursts (a command,
 * a login banner, a compile log), so a per-chunk push would spend the relay's bandwidth on the
 * first 3 lines of a 200-line answer; coalescing inside this window sends the window that matters
 * and still refreshes the relay well inside the operator's 5-second observation window.
 */
export const DEFAULT_THROTTLE_MS = 500

const read = value => typeof value === 'function' ? value() : value

/**
 * The one window rule the push contract needs: 1-based, contiguous, non-empty, string lines.
 * `relayWork` and the pusher both validate the capture with this, so a bad buffer cannot reach
 * `POST /v1/context.push` from either trigger and be reported as a relay bug.
 */
export function validPushWindow (win) {
  const { lines, fromLine, toLine } = win ?? {}
  if (!Array.isArray(lines) || !lines.length) return false
  if (!Number.isSafeInteger(fromLine) || fromLine < 1) return false
  if (!Number.isSafeInteger(toLine) || toLine < fromLine) return false
  if (toLine - fromLine + 1 !== lines.length) return false
  return lines.every(line => typeof line === 'string')
}

/**
 * The `pushContext()` input, in one place. `relayWork` sends the same shape for a request
 * (`trigger: 'hermes_request'`); the tab's own output sends it for itself (`trigger: 'output'`).
 * The prompt sample is the terminator the cursor proved, never the prompt line — and it is only
 * added when it exists, so an empty sample cannot erase what the relay already learned.
 */
export function contextPushInput ({
  tabId, sessionId, host, win, promptSample: sample, trigger, clock = Date.now,
} = {}) {
  if (!validPushWindow(win)) throw new Error('context.push needs a valid window')
  const input = {
    session_id: sessionId,
    trigger,
    tab_id: tabId,
    host,
    lines: win.lines,
    range: { fromLine: win.fromLine, toLine: win.toLine, at: clock() },
  }
  if (typeof sample === 'string' && sample.length > 0) input.prompt_sample = sample
  return input
}

/**
 * Push this tab's window whenever the terminal produces output.
 *
 * This is the producer the relay's `/v1/tabs` counters describe: before it existed the only caller
 * of `POST /v1/context.push` was the inbox poll, so a tab that nobody had asked about never pushed
 * and its `line_count`/`prompt` stayed at the first snapshot for ever (t_be4c2c0d).
 *
 * Deliberate properties:
 *   - one push per throttle window, and never two pushes in flight at once (bursts coalesce);
 *   - a failed push is reported through `onEvent` and dropped — the terminal keeps painting;
 *   - `stop()` is idempotent and detaches the timer, so a closed tab cannot push.
 */
export function createContextPusher ({
  client, capture, tabId, sessionId, host, sample,
  clock = Date.now,
  throttleMs = DEFAULT_THROTTLE_MS,
  trigger = 'output',
  setTimer = (handler, ms) => setTimeout(handler, ms),
  clearTimer = handle => clearTimeout(handle),
  onEvent,
} = {}) {
  if (typeof client?.pushContext !== 'function') {
    throw new Error('createContextPusher requires a client with pushContext()')
  }
  if (typeof capture !== 'function') {
    throw new Error('createContextPusher requires a capture() window reader')
  }

  let timer = null
  let inFlight = false
  let queued = false
  let stopped = false

  function emit (event) {
    try { onEvent?.(event) } catch { /* an observer must not break the push path */ }
  }

  function schedule () {
    if (stopped || timer !== null) return
    const wait = Math.max(0, Number(throttleMs) || 0)
    timer = setTimer(() => {
      timer = null
      void flush()
    }, wait)
  }

  async function flush () {
    if (stopped) return null
    if (inFlight) {
      // An answer arrived while a push was running: send one more when it finishes, not five.
      queued = true
      return null
    }
    inFlight = true
    try {
      const win = read(capture)
      if (!validPushWindow(win)) {
        emit({ type: 'skipped', reason: win === null ? 'no_window' : 'bad_window' })
        return null
      }
      const input = contextPushInput({
        tabId: read(tabId), sessionId: read(sessionId), host: read(host), win,
        promptSample: typeof sample === 'function' ? sample() : null,
        trigger, clock,
      })
      const response = await client.pushContext(input)
      emit({ type: 'push', lines: input.lines.length, trigger, trusted: response?.prompt?.trusted === true })
      return response
    } catch (error) {
      emit({ type: 'error', where: 'push', code: typeof error?.code === 'string' ? error.code : 'internal_error' })
      return null
    } finally {
      inFlight = false
      if (queued && !stopped) {
        queued = false
        schedule()
      }
    }
  }

  return {
    /** A terminal chunk arrived. Throttled; never pushes synchronously. */
    onData () { if (!stopped) schedule() },
    flush,
    stop () {
      stopped = true
      if (timer !== null) {
        clearTimer(timer)
        timer = null
      }
    },
    get pending () { return timer !== null || inFlight },
    get maxLines () { return MAX_LINES },
  }
}

/**
 * Attach a pusher to the terminal's own output stream.
 *
 * The stream is the same `session.output$` the terminal paints from, so the relay's view of the tab
 * cannot fall behind the tab. It is deliberately NOT the proposal service / bar model: that model
 * notifies only when a proposal changes, which is why "push on the bar" left a tab with no proposal
 * pushing nothing at all.
 */
export function attachContextPush ({ output$, pusher } = {}) {
  if (typeof output$?.subscribe !== 'function') {
    throw new Error('attachContextPush requires an output$ observable')
  }
  if (typeof pusher?.onData !== 'function') {
    throw new Error('attachContextPush requires a pusher with onData()')
  }
  const subscription = output$.subscribe(data => pusher.onData(data))
  return () => {
    try { subscription?.unsubscribe?.() } catch { /* already torn down */ }
  }
}
