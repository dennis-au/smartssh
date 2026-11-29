import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sweepLogPath, classifyStop, formatStop, formatEvent } from '../app/measureSweepLog.mjs'

const target = { caseId: '911x512', wCss: 911, hCss: 512 }
const resizeFailed = {
  ...target,
  resized: false,
  code: 'not-applied',
  actual: { wCss: 683, hCss: 512 },
  note: 'window resize to 911x512 did not take effect: the content size is 683x512',
}
const resized = { ...target, resized: true, code: 'resized', actual: { wCss: 911, hCss: 512 } }
const noAnswer = {
  ...resized,
  reading: { measured: false, note: 'the renderer did not answer the 911x512 read within 5000ms' },
}
const wrongGeometry = {
  ...resized,
  reading: { measured: false, note: 'runtime window 683x512 is not case 911x512 (911x512 +/-2)' },
}

function source (relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
}

// Class methods open and close at four spaces; nested blocks have deeper indentation.
function methodBody (text, signature) {
  const start = text.indexOf(`\n    ${signature} {\n`)
  assert.notEqual(start, -1, `missing signature: ${signature}`)
  const bodyStart = text.indexOf('\n', start + 1) + 1
  const end = text.indexOf('\n    }\n', bodyStart)
  assert.notEqual(end, -1, `missing closing brace: ${signature}`)
  return text.slice(bodyStart, end)
}

/**
 * The sweep request must be sent from the terminal start-up path, right after the stop-read
 * subscription is wired, and never from a chip/model update. On VM 210 the request used to hang off
 * `syncSmartSSHChip()`, which only runs when a published bar model *changes*: with no relay the model
 * stays null, publish(null) notifies nobody, and no sweep was ever requested (5/5 runs 1/3, the window
 * never moved). These checks are the guard; the mutants below are what prove the guard can go red.
 */
function assertSweepRequestPlacement (text) {
  const start = methodBody(text, 'protected startSmartSSHProposal (): void')
  const sync = methodBody(text, 'private syncSmartSSHChip (): void')
  const subscription = start.indexOf('this.hostApp.measurementReadRequest$.subscribe(')
  const request = start.indexOf('this.hostApp.requestMeasurementSweep()')
  assert.ok(subscription >= 0, 'the measure-read subscription is wired in startSmartSSHProposal')
  assert.ok(request > subscription, 'the sweep is requested after the read subscription is wired')
  assert.doesNotMatch(sync, /\brequestMeasurementSweep\s*\(/, 'syncSmartSSHChip must not request the sweep')
}

/** The main side must write the durable log and keep a bounded retry for an early request. */
function assertMainSweepWiring (text) {
  assert.match(text, /^import .*\bsweepLogPath\b.* from ['"][^'"]*\/measureSweepLog\.mjs['"]/m)
  assert.match(text, /^\s*appendFileSync\(sweepLogPath\(app\.getPath\('userData'\)\)/m)
  assert.match(text, /^const MEASURE_SWEEP_ATTEMPTS = 3$/m)
  assert.match(text, /^const MEASURE_SWEEP_RETRY_MS = 800$/m)
  const sweep = methodBody(text, 'private async runMeasurementSweep (): Promise<void>')
  assert.match(sweep, /for \(let attempt = 1; attempt <= MEASURE_SWEEP_ATTEMPTS; attempt\+\+\)/)
  assert.match(sweep, /setTimeout\(resolve, MEASURE_SWEEP_RETRY_MS\)/)
  assert.match(sweep, /appendSweepLog\(\(\) => formatStop\(stop\)\)/, 'every stop is logged')
  return sweep
}

let passed = 0
let total = 0
function test (name, run) {
  total++
  try {
    run()
    passed++
    console.log(`PASS ${name}`)
  } catch (error) {
    process.exitCode = 1
    console.error(`FAIL ${name}: ${error.message}`)
  }
}

test('sweep log path is under userData and rejects empty input', () => {
  assert.equal(sweepLogPath('C:\\work\\x\\data'), 'C:\\work\\x\\data\\measure-sweep.log')
  assert.throws(() => sweepLogPath(''), TypeError)
  assert.throws(() => sweepLogPath('   '), TypeError)
})

test('stop classification distinguishes the three failures from a measured stop', () => {
  assert.equal(classifyStop(resizeFailed), 'resize-failed')
  assert.equal(classifyStop(noAnswer), 'renderer-no-answer')
  assert.equal(classifyStop(wrongGeometry), 'renderer-wrong-geometry')
  assert.equal(classifyStop({ ...resized, reading: { measured: true } }), 'resized')
})

test('a failed resize is never reported as a renderer failure (and the reverse)', () => {
  assert.match(formatStop(resizeFailed), /^kind=resize-failed /)
  assert.doesNotMatch(formatStop(resizeFailed), /renderer-/)
  assert.match(formatStop(noAnswer), /^kind=renderer-no-answer /)
  assert.doesNotMatch(formatStop(noAnswer), /resize-failed/)
  assert.match(formatStop(wrongGeometry), /^kind=renderer-wrong-geometry /)
  assert.match(formatStop(wrongGeometry), /note="runtime window 683x512 is not case 911x512/)
})

test('stop lines preserve geometry, attempts, verdict, and escaped evidence', () => {
  const stop = { ...wrongGeometry, actual: null, reading: {
    ...wrongGeometry.reading,
    attempts: 12,
    note: wrongGeometry.reading.note + '\r\nxterm said "not ready" at C:\\work',
  } }
  assert.equal(formatStop(stop), 'kind=renderer-wrong-geometry case=911x512 requested=911x512 ' +
    'resized=true code=resized actual=unknown attempts=12 measured=false ' +
    'note="runtime window 683x512 is not case 911x512 (911x512 +/-2) xterm said \\"not ready\\" at C:\\\\work"')
  const failed = formatStop(resizeFailed)
  assert.equal(failed, 'kind=resize-failed case=911x512 requested=911x512 resized=false ' +
    `code=not-applied actual=683x512 attempts=0 measured=false note="${resizeFailed.note}"`)
  assert.equal(formatStop({ ...resized, reading: { measured: true, attempts: 2 } }),
    'kind=resized case=911x512 requested=911x512 resized=true code=resized actual=911x512 attempts=2 measured=true note=""')
})

test('event lines keep field order and escape values using the same rules', () => {
  assert.equal(formatEvent('sweep-request', { ts: '2026-01-01T00:00:00.000Z', attempt: 1, detail: 'one\ntwo "three"' }),
    'kind=sweep-request ts=2026-01-01T00:00:00.000Z attempt=1 detail="one two \\"three\\""')
})

test('terminal startup requests the sweep after wiring reads, not on chip updates', () => {
  assertSweepRequestPlacement(source('../../tabby-terminal/src/api/baseTerminalTab.component.ts'))
})

test('the shipped source must NOT request the sweep from a model/chip update (mutants)', () => {
  const text = source('../../tabby-terminal/src/api/baseTerminalTab.component.ts')
  const calls = text.match(/this\.hostApp\.requestMeasurementSweep\(\)/g) ?? []
  assert.equal(calls.length, 1, 'exactly one sweep request in the whole component')
  // mutant 1: drop the request from the start-up path
  assert.throws(() => assertSweepRequestPlacement(text.replace('this.hostApp.requestMeasurementSweep()', '')),
    /after the read subscription|missing signature|must not request/)
  // mutant 2: ask before the read subscription is wired (a tab that cannot answer yet)
  const early = text.replace('    protected startSmartSSHProposal (): void {\n',
    '    protected startSmartSSHProposal (): void {\n        this.hostApp.requestMeasurementSweep()\n')
  assert.throws(() => assertSweepRequestPlacement(early), /after the read subscription/)
  // mutant 3: put the request back where it was — on every chip/model update
  const back = text.replace('        // The measurement sweep request belongs to startSmartSSHProposal(), not model updates.',
    '        this.hostApp.requestMeasurementSweep()')
  assert.throws(() => assertSweepRequestPlacement(back), /must not request the sweep/)
})

test('main sweep appends to the userData log and bounds whole-sweep retries', () => {
  const text = source('../../app/lib/window.ts')
  const sweep = assertMainSweepWiring(text)
  // mutant 4: no durable log line
  assert.throws(() => assertMainSweepWiring(text.replace(/\n\s*appendFileSync\(sweepLogPath\(app\.getPath\('userData'\)\), format\(\) \+ '\\n', 'utf8'\)/, '')),
    /appendFileSync|appendSweepLog/)
  // mutant 5: a single attempt, so a request that lands before the first layout is final
  assert.throws(() => assertMainSweepWiring(text.replace('const MEASURE_SWEEP_ATTEMPTS = 3', 'const MEASURE_SWEEP_ATTEMPTS = 1')),
    /MEASURE_SWEEP_ATTEMPTS = 3/)
  // mutant 6: stop evidence without the per-stop line
  assert.throws(() => assertMainSweepWiring(text.replace('appendSweepLog(() => formatStop(stop))', 'void stop')),
    /every stop is logged/)
  assert.match(sweep, /measured > 0/)
})

console.log(`${passed}/${total} passed`)
