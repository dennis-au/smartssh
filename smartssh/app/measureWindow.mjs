import { buildMeasurement, CASE_SPEC } from './proposalService.mjs'
import { isMeasureEnabled } from './metricsPath.mjs'
import { CASE_IDS } from '../core/metrics.mjs'

export const DEFAULT_MEASURE_CASE = '683x512'

/**
 * The same +/- the writer uses to decide whether a runtime viewport IS a case (proposalService's
 * VIEWPORT_TOLERANCE_CSS). Kept as its own constant so a window that cannot be put at a case
 * geometry is judged by the same number the writer will judge the viewport by.
 */
export const RESIZE_TOLERANCE_CSS = 2
export const DEFAULT_RESIZE_TIMEOUT_MS = 2000
export const DEFAULT_RESIZE_POLL_MS = 25
/** Extra wait after the size is confirmed, before the renderer is asked for a reading. */
export const DEFAULT_SETTLE_MS = 0
/** Extra wait after a reading, before the window moves to the next case. */
export const DEFAULT_DWELL_MS = 0
/** How many times a sweep stop re-asks the renderer for its viewport before giving up. */
export const DEFAULT_STOP_ATTEMPTS = 12
/** How long a sweep stop waits between two reads (one is enough when the layout is already there). */
export const DEFAULT_STOP_RETRY_MS = 100

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

/** `911x512`, or `unknown` when a size cannot be described honestly. */
function sizeLabel (size) {
  return size && Number.isFinite(size.wCss) && Number.isFinite(size.hCss)
    ? `${size.wCss}x${size.hCss}`
    : 'unknown'
}

function withinTolerance (actual, target, tolerance) {
  return !!actual &&
    Math.abs(actual.wCss - target.wCss) <= tolerance &&
    Math.abs(actual.hCss - target.hCss) <= tolerance
}

/**
 * Every case a measurement run has to visit, in contract order (`CASE_IDS`).
 *
 * Frozen on purpose: these are the design values from CASE_SPEC, and a run may never widen or
 * narrow them to whatever the window happened to be. The window is moved to the case; the case is
 * never moved to the window.
 */
export const MEASURE_CASES = Object.freeze(CASE_IDS.map(caseId => Object.freeze({
  caseId,
  wCss: CASE_SPEC[caseId].window.wCss,
  hCss: CASE_SPEC[caseId].window.hCss,
})))

/**
 * In measurement mode the window has to BE the case geometry. Otherwise the renderer can only
 * declare the numbers and the judge -- correctly -- refuses a file with no live measurement.
 * @param {Record<string, string|undefined>} [env]
 * @returns {null|{caseId: string, width: number|null, height: number|null, note: string}}
 */
export function measurementWindow (env = {}) {
  // One switch, one meaning: isMeasureEnabled() is the same predicate the recorder uses.
  if (!isMeasureEnabled(env)) return null
  const raw = env.SMARTSSH_MEASURE_CASE
  const caseId = (typeof raw === 'string' && raw.trim()) || DEFAULT_MEASURE_CASE
  if (!Object.prototype.hasOwnProperty.call(CASE_SPEC, caseId)) {
    return { caseId, width: null, height: null, note: `SMARTSSH_MEASURE_CASE must be one of ${Object.keys(CASE_SPEC).join(', ')}; got ${caseId}` }
  }
  const { wCss, hCss } = CASE_SPEC[caseId].window
  return { caseId, width: wCss, height: hCss, note: '' }
}

/**
 * Which case geometries a measurement run has to visit.
 *
 * `SMARTSSH_MEASURE=1` alone means all three (the point of the run is full viewport coverage);
 * `SMARTSSH_MEASURE_CASE` narrows it to one case for a targeted re-run. A typo yields no cases and
 * a note -- never a silently shortened plan.
 * @param {Record<string, string|undefined>} [env]
 * @returns {null|{cases: Array<{caseId: string, wCss: number, hCss: number}>, selected: string|null, note: string}}
 */
export function measurementPlan (env = {}) {
  if (!isMeasureEnabled(env)) return null
  const raw = env.SMARTSSH_MEASURE_CASE
  const selected = typeof raw === 'string' ? raw.trim() : ''
  if (selected && !hasOwn(CASE_SPEC, selected)) {
    return {
      cases: [],
      selected,
      note: `SMARTSSH_MEASURE_CASE must be one of ${Object.keys(CASE_SPEC).join(', ')}; got ${selected}`,
    }
  }
  const cases = (selected ? MEASURE_CASES.filter(entry => entry.caseId === selected) : MEASURE_CASES)
    .map(entry => ({ caseId: entry.caseId, wCss: entry.wCss, hCss: entry.hCss }))
  return { cases, selected: selected || null, note: '' }
}

/** The window's current content size, or null when this host cannot report one. */
export function readContentSize (win) {
  if (!win || typeof win.getContentSize !== 'function') return null
  try {
    const size = win.getContentSize()
    if (!Array.isArray(size) || size.length < 2) return null
    const [wCss, hCss] = size
    if (!Number.isFinite(wCss) || !Number.isFinite(hCss)) return null
    return { wCss, hCss }
  } catch {
    return null
  }
}

/**
 * Put the window at one case geometry and wait until the window itself reports it took.
 *
 * The reported size -- not the requested one -- is the evidence. A host that cannot resize, a
 * destroyed window, or a window that silently clamps the request all return `ok:false` plus a
 * `note`; the caller must then fall back to declared geometry. Nothing here pretends.
 *
 * @param {any} win Electron BrowserWindow (or a stand-in with getContentSize/setContentSize)
 * @param {{caseId?: string, wCss: number, hCss: number}} target
 * @param {{tolerance?: number, timeoutMs?: number, pollMs?: number, delay?: (ms: number) => Promise<void>, now?: () => number}} [options]
 * @returns {Promise<{ok: boolean, code: 'resized'|'unsupported'|'destroyed'|'threw'|'not-applied', actual: {wCss: number, hCss: number}|null, note: string}>}
 */
export async function resizeWindowTo (win, target, options = {}) {
  const {
    tolerance = RESIZE_TOLERANCE_CSS,
    timeoutMs = DEFAULT_RESIZE_TIMEOUT_MS,
    pollMs = DEFAULT_RESIZE_POLL_MS,
    delay = wait,
    now = Date.now,
  } = options
  const wanted = sizeLabel(target)
  if (!win || typeof win !== 'object') {
    return {
      ok: false,
      code: 'unsupported',
      actual: null,
      note: `window resize is unavailable: no window was supplied, so ${wanted} cannot be measured (declared geometry)`,
    }
  }
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) {
    return {
      ok: false,
      code: 'destroyed',
      actual: null,
      note: `window resize is unavailable: the window is destroyed, so ${wanted} cannot be measured (declared geometry)`,
    }
  }
  if (typeof win.setContentSize !== 'function' || typeof win.getContentSize !== 'function') {
    return {
      ok: false,
      code: 'unsupported',
      actual: null,
      note: `window resize is unsupported in this environment (BrowserWindow.setContentSize/getContentSize missing), ` +
        `so ${wanted} cannot be measured (declared geometry)`,
    }
  }
  try {
    win.setContentSize(target.wCss, target.hCss)
  } catch (error) {
    return {
      ok: false,
      code: 'threw',
      actual: readContentSize(win),
      note: `window resize to ${wanted} threw: ${error && error.message ? error.message : String(error)} (declared geometry)`,
    }
  }

  const started = now()
  let actual = readContentSize(win)
  for (;;) {
    if (withinTolerance(actual, target, tolerance)) return { ok: true, code: 'resized', actual, note: '' }
    if (now() - started >= timeoutMs) {
      return {
        ok: false,
        code: 'not-applied',
        actual,
        note: `window resize to ${wanted} did not take effect: the content size is ${sizeLabel(actual)} after ${timeoutMs}ms ` +
          '(headless or clamped window?), so this case keeps its declared geometry',
      }
    }
    await delay(pollMs)
    actual = readContentSize(win)
  }
}

/**
 * Read the renderer at one sweep stop, re-asking until it reports a viewport that IS this case.
 *
 * The 120ms poll is a race against the stop: a window that has just been resized can be reported
 * with no layout at all for a few frames (`xterm.rows === 0`, a 0px-high content rect), and a
 * single blind tick was enough to lose a case for a whole acceptance run (t_b10bd9b5). A stop is
 * therefore *confirmed*, not sampled: the sweep asks, and keeps asking until the renderer answers
 * with the geometry the window was put at, or the bounded budget runs out and the last reason is
 * reported honestly.
 *
 * `read(attempt)` returns `{ measured, measuredViewport?, note? }` -- the renderer's own verdict for
 * this case (`buildMeasurement`). A read that throws is one attempt with a reason, never an abort.
 *
 * @param {{
 *   caseId: string,
 *   read: (attempt: number) => Promise<{measured?: boolean, measuredViewport?: any, note?: string}>|{measured?: boolean, measuredViewport?: any, note?: string},
 *   attempts?: number, retryMs?: number, delay?: (ms: number) => Promise<void>,
 * }} options
 * @returns {Promise<{measured: boolean, measuredViewport: any|null, note: string, attempts: number}>}
 */
export async function measureAtStop (options = {}) {
  const caseId = options.caseId
  const read = options.read
  const budget = Math.max(1, Math.trunc(options.attempts ?? DEFAULT_STOP_ATTEMPTS))
  const retryMs = options.retryMs ?? DEFAULT_STOP_RETRY_MS
  const delay = options.delay ?? wait
  if (typeof read !== 'function') {
    return { measured: false, measuredViewport: null, attempts: 0, note: `the host has no way to read ${caseId} at this stop` }
  }
  let reason = ''
  for (let attempt = 1; attempt <= budget; attempt++) {
    let reply
    try {
      reply = await read(attempt)
    } catch (error) {
      reply = {
        measured: false,
        note: `reading ${caseId} at the stop threw: ${error && error.message ? error.message : String(error)}`,
      }
    }
    if (reply && reply.measured === true && reply.measuredViewport) {
      return { measured: true, measuredViewport: reply.measuredViewport, attempts: attempt, note: '' }
    }
    const note = reply && typeof reply.note === 'string' ? reply.note.trim() : ''
    reason = note || `the renderer supplied no runtime viewport for ${caseId} (attempt ${attempt} of ${budget})`
    if (attempt < budget) await delay(retryMs)
  }
  return { measured: false, measuredViewport: null, attempts: budget, note: reason }
}

/** Put the original content size back; a failed restore is reported, not thrown. */
async function restoreContentSize (win, original, options) {
  if (!original) {
    return { ok: false, actual: readContentSize(win), note: 'the original window size was not readable, so it could not be restored' }
  }
  if (!win || typeof win.setContentSize !== 'function') {
    return { ok: false, actual: null, note: 'window resize is unsupported, so the original window size could not be restored' }
  }
  if (typeof win.isDestroyed === 'function' && win.isDestroyed()) {
    return { ok: false, actual: null, note: 'the window is destroyed, so the original size did not need restoring' }
  }
  try {
    win.setContentSize(original.wCss, original.hCss)
  } catch (error) {
    return { ok: false, actual: readContentSize(win), note: `restoring ${sizeLabel(original)} threw: ${error && error.message ? error.message : String(error)}` }
  }
  const { delay = wait, now = Date.now } = options
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_RESIZE_TIMEOUT_MS, 1000)
  const started = now()
  for (;;) {
    const actual = readContentSize(win)
    if (withinTolerance(actual, original, options.tolerance ?? RESIZE_TOLERANCE_CSS)) return { ok: true, actual, note: '' }
    if (now() - started >= timeoutMs) {
      return { ok: false, actual, note: `the original window size ${sizeLabel(original)} was not restored (content size ${sizeLabel(actual)})` }
    }
    await delay(options.pollMs ?? DEFAULT_RESIZE_POLL_MS)
  }
}

/**
 * Drive the window through every case geometry, in order, and put the original size back.
 *
 * This is what the app uses: the window is the measuring instrument, so one app start can cover
 * all three geometries. `onStop` runs while the window sits at a case (the renderer reads its real
 * viewport there); a case whose resize did not take effect is reported as `resized:false` with a
 * note and is never passed to `onStop` as if it were that geometry.
 *
 * @param {{
 *   window: any,
 *   cases: Array<{caseId: string, wCss: number, hCss: number}>,
 *   onStop?: (stop: {caseId: string, wCss: number, hCss: number, actual: {wCss: number, hCss: number}|null}) => Promise<any>|any,
 *   tolerance?: number, timeoutMs?: number, pollMs?: number,
 *   delay?: (ms: number) => Promise<void>, now?: () => number,
 *   settleMs?: number, dwellMs?: number,
 * }} options
 * @returns {Promise<{enabled: boolean, original: {wCss: number, hCss: number}|null, stops: any[], restored: {ok: boolean, actual: any, note: string}}>}
 */
export async function sweepWindowCases (options = {}) {
  const win = options.window
  const cases = Array.isArray(options.cases) ? options.cases : []
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
  const dwellMs = options.dwellMs ?? DEFAULT_DWELL_MS
  const delay = options.delay ?? wait
  const resizeOptions = {
    tolerance: options.tolerance,
    timeoutMs: options.timeoutMs,
    pollMs: options.pollMs,
    delay,
    now: options.now,
  }

  const original = readContentSize(win)
  const stops = []
  let failure = null
  try {
    for (const entry of cases) {
      const target = { caseId: entry.caseId, wCss: entry.wCss, hCss: entry.hCss }
      const resized = await resizeWindowTo(win, target, resizeOptions)
      let reading = null
      if (resized.ok && typeof options.onStop === 'function') {
        if (settleMs > 0) await delay(settleMs)
        reading = await options.onStop({ ...target, actual: resized.actual })
      }
      stops.push({
        caseId: target.caseId,
        wCss: target.wCss,
        hCss: target.hCss,
        resized: resized.ok,
        code: resized.code,
        actual: resized.actual,
        note: resized.note,
        reading: reading ?? null,
      })
      if (dwellMs > 0) await delay(dwellMs)
    }
  } catch (error) {
    failure = error
  }
  const restored = await restoreContentSize(win, original, { ...resizeOptions, timeoutMs: options.timeoutMs })
  if (failure) throw failure
  return { enabled: cases.length > 0, original, stops, restored }
}

/**
 * Resize through every case, read the runtime viewport at each stop, and build the three
 * measurement records the writer/judge consume.
 *
 * Honesty rules, all enforced by construction:
 *  * a viewport is only supplied for a case whose resize actually took effect;
 *  * `buildMeasurement` still decides measured vs declared (geometry within +/-2px, complete
 *    reading), so a renderer that reports something else yields `measured:false`;
 *  * every fallback carries a `measurementNote` naming the real reason.
 *
 * @param {{
 *   window: any,
 *   measure?: (caseId: string, actual: {wCss: number, hCss: number}) => Promise<any>|any,
 *   env?: Record<string, string|undefined>,
 *   plan?: {cases: Array<{caseId: string, wCss: number, hCss: number}>, selected?: string|null, note?: string}|null,
 *   armed: boolean, gateReason?: string, state?: string,
 *   tolerance?: number, timeoutMs?: number, pollMs?: number,
 *   delay?: (ms: number) => Promise<void>, now?: () => number,
 *   settleMs?: number, dwellMs?: number,
 * }} options
 * @returns {Promise<{enabled: boolean, plan: any, measurements: any[], stops: any[], restored: any, note: string}>}
 */
export async function measureAllCases (options = {}) {
  const plan = options.plan === undefined ? measurementPlan(options.env ?? {}) : options.plan
  if (!plan) return { enabled: false, plan: null, measurements: [], stops: [], restored: null, note: '' }
  if (!Array.isArray(plan.cases) || plan.cases.length === 0) {
    return { enabled: true, plan, measurements: [], stops: [], restored: null, note: plan.note ?? '' }
  }
  if (typeof options.armed !== 'boolean') {
    throw new Error('measureAllCases requires the live armed state (options.armed must be a boolean); armed is never assumed')
  }
  const { armed, gateReason = '', state = 'offline' } = options

  const sweep = await sweepWindowCases({
    ...options,
    cases: plan.cases,
    onStop: async ({ caseId, actual }) => {
      if (typeof options.measure !== 'function') {
        return { measuredViewport: null, note: 'the host has no runtime measurement hook, so no viewport was read' }
      }
      try {
        const reading = (await options.measure(caseId, actual)) ?? {}
        return { measuredViewport: reading.measuredViewport ?? null }
      } catch (error) {
        return {
          measuredViewport: null,
          note: `reading the runtime viewport of ${caseId} failed: ${error && error.message ? error.message : String(error)}`,
        }
      }
    },
  })

  const measurements = sweep.stops.map(stop => {
    const viewport = stop.reading?.measuredViewport ?? null
    const note = !stop.resized
      ? stop.note
      : (stop.reading?.note ?? (viewport ? '' : 'the renderer supplied no runtime viewport for this case'))
    return buildMeasurement(stop.caseId, {
      armed,
      gateReason,
      state,
      measuredViewport: viewport,
      measurementNote: note,
    })
  })
  return { enabled: true, plan, measurements, stops: sweep.stops, restored: sweep.restored, note: plan.note ?? '' }
}
