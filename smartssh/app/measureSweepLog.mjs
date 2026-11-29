import { join, win32 } from 'node:path'

export const SWEEP_LOG_FILE = 'measure-sweep.log'

export function sweepLogPath (userDataDir) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    throw new TypeError('sweepLogPath: userDataDir is required')
  }
  const joinPath = /^(?:[a-z]:[\\/]|\\\\)/i.test(userDataDir) ? win32.join : join
  return joinPath(userDataDir, SWEEP_LOG_FILE)
}

/** Classify the resize first: if it never took, the renderer is not at fault. A measured
 * reading confirms the stop; an "is not case" note proves the renderer answered with the
 * wrong geometry. All other unmeasured readings count as no usable answer.
 */
export function classifyStop (stop) {
  if (stop.resized !== true) return 'resize-failed'
  if (stop.reading?.measured === true) return 'resized'
  if (/is not case/.test(stop.reading?.note ?? '')) return 'renderer-wrong-geometry'
  return 'renderer-no-answer'
}

function valueLabel (value, quoted) {
  const text = String(value).replace(/\r\n|[\r\n\u2028\u2029]/g, ' ')
  return quoted || !text || /[\s"\\]/.test(text) ? JSON.stringify(text) : text
}

export function formatEvent (kind, fields) {
  return [`kind=${valueLabel(kind)}`, ...Object.entries(fields).map(([key, value]) =>
    `${key}=${valueLabel(value, key === 'note')}`)].join(' ')
}

export function formatStop (stop) {
  const actual = stop.actual
  const resized = stop.resized === true
  return formatEvent(classifyStop(stop), {
    case: stop.caseId,
    requested: `${stop.wCss}x${stop.hCss}`,
    resized,
    code: stop.code,
    actual: Number.isFinite(actual?.wCss) && Number.isFinite(actual?.hCss) ? `${actual.wCss}x${actual.hCss}` : 'unknown',
    attempts: stop.reading?.attempts ?? 0,
    measured: stop.reading?.measured === true,
    note: (resized ? stop.reading?.note ?? stop.note : stop.note) ?? '',
  })
}
