import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_MEASURE_CASE,
  MEASURE_CASES,
  RESIZE_TOLERANCE_CSS,
  measureAllCases,
  measureAtStop,
  measurementPlan,
  measurementWindow,
  readContentSize,
  resizeWindowTo,
  sweepWindowCases,
} from '../app/measureWindow.mjs'
import { CASE_SPEC, VIEWPORT_TOLERANCE_CSS, createProposalService } from '../app/proposalService.mjs'
import { CASE_IDS, countLive, parseMetrics } from '../core/metrics.mjs'
import { writeMetrics } from '../core/metricsWriter.mjs'

const check = fileURLToPath(new URL('../core/metrics-check.mjs', import.meta.url))
const build = { version: 'test', commit: 'abcd123', sha256: 'a'.repeat(64) }

let fails = 0
const tests = []
/**
 * Registered, not started: the async tests are awaited in order at the bottom of this file, so the
 * exit code is decided after every assertion has run. Starting them from the call site and setting
 * process.exitCode immediately would print FAIL and still exit 0.
 */
function t (name, fn) {
  tests.push([name, fn])
}

/**
 * A stand-in for an Electron BrowserWindow. The reported content size -- not the request -- is the
 * evidence, so every knob here changes what the window *reports*, exactly like a real host:
 *  - apply:false        -> setContentSize is accepted and silently ignored (headless / no WM)
 *  - clamp:{...}        -> the host clamps to the screen work area
 *  - offset:{w,h}       -> the host lands a pixel or two off the request (still within tolerance)
 *  - throws             -> setContentSize throws
 *  - dieAfter:true      -> isDestroyed() flips true after the first set
 */
function mockWindow (options = {}) {
  const {
    initial = { wCss: 683, hCss: 512 },
    apply = true,
    clamp = null,
    offset = { wCss: 0, hCss: 0 },
    throws = false,
    resizeCapable = true,
  } = options
  const state = { wCss: initial.wCss, hCss: initial.hCss, calls: [], destroyed: false }
  const win = {
    state,
    isDestroyed: () => state.destroyed,
    getContentSize: resizeCapable ? () => [state.wCss, state.hCss] : undefined,
    setContentSize: resizeCapable
      ? (wCss, hCss) => {
        state.calls.push([wCss, hCss])
        if (throws) throw new Error('setContentSize blew up')
        if (!apply) return
        state.wCss = clamp ? Math.min(wCss + offset.wCss, clamp.wCss) : wCss + offset.wCss
        state.hCss = clamp ? Math.min(hCss + offset.hCss, clamp.hCss) : hCss + offset.hCss
      }
      : undefined,
  }
  return win
}

/** A clock whose only source of movement is the injected delay. */
function fakeClock (stepMs = 500) {
  let time = 0
  return {
    now: () => time,
    delay: async () => { time += stepMs },
  }
}

/** Honest renderer stand-in: reports the window it can actually see, at the given DPR. */
function measureFromWindow (win, { dpr = 1.25, rows = 24, cols = 78, override = null } = {}) {
  const calls = []
  const measure = async (caseId) => {
    calls.push(caseId)
    if (override) return override(caseId, win)
    const [wCss, hCss] = win.getContentSize()
    return {
      measuredViewport: { wCss, hCss, devicePixelRatio: dpr, rows, cols, heightPx: rows * 18, cellHeightPx: 18 },
    }
  }
  measure.calls = calls
  return measure
}

function runJudge (text) {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-live-measure-3of3-'))
  try {
    const file = join(dir, 'metrics.json')
    writeFileSync(file, text)
    const run = spawnSync(process.execPath, [check, '--metrics', file, '--exe-sha', build.sha256], { encoding: 'utf8' })
    assert.ifError(run.error)
    return run
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The proven acceptance run has no relay token; measured-ness must not depend on being armed. */
const offline = { armed: false, gateReason: 'token_empty', state: 'offline' }

/** The fields the judge reads that a measurement does not carry on its own. */
function decorate (measurement) {
  return {
    ...measurement,
    gate: 'prompt_dirty',
    gateReason: 'token_empty',
    trust: 'watch',
    autoRun: 'off',
    barMountedWhenNoProposal: false,
  }
}

t('the plan visits all three design geometries in contract order when only SMARTSSH_MEASURE=1 is set', () => {
  const plan = measurementPlan({ SMARTSSH_MEASURE: '1' })
  assert.deepEqual(plan.cases.map(c => c.caseId), CASE_IDS)
  assert.equal(plan.selected, null)
  assert.equal(plan.note, '')
  for (const entry of plan.cases) {
    // Design values, untouched: the case geometry must never be reshaped to match a runtime window.
    assert.deepEqual({ wCss: entry.wCss, hCss: entry.hCss }, {
      wCss: CASE_SPEC[entry.caseId].window.wCss,
      hCss: CASE_SPEC[entry.caseId].window.hCss,
    })
  }
  assert.deepEqual(MEASURE_CASES.map(c => c.caseId), CASE_IDS)
  assert.equal(Object.isFrozen(MEASURE_CASES), true)
  assert.equal(MEASURE_CASES[0].caseId, DEFAULT_MEASURE_CASE)
  // The window still opens at the default case geometry.
  assert.deepEqual(measurementWindow({ SMARTSSH_MEASURE: '1' }), { caseId: DEFAULT_MEASURE_CASE, width: 683, height: 512, note: '' })
})

t('measurement mode off yields no plan at all', () => {
  for (const value of [undefined, '0', 'true', '']) {
    assert.equal(measurementPlan({ SMARTSSH_MEASURE: value }), null)
  }
})

t('SMARTSSH_MEASURE_CASE narrows the sweep to one case; a typo yields no cases and a reason', () => {
  const narrow = measurementPlan({ SMARTSSH_MEASURE: '1', SMARTSSH_MEASURE_CASE: ' 911x512 ' })
  assert.deepEqual(narrow.cases, [{ caseId: '911x512', wCss: 911, hCss: 512 }])
  assert.equal(narrow.selected, '911x512')
  const typo = measurementPlan({ SMARTSSH_MEASURE: '1', SMARTSSH_MEASURE_CASE: '911x513' })
  assert.deepEqual(typo.cases, [])
  assert.match(typo.note, /SMARTSSH_MEASURE_CASE must be one of 683x512, 911x512, 900-high-split; got 911x513/)
})

t('all three cases are measured:true from the real window size, and the original size is restored', async () => {
  const win = mockWindow()
  const measure = measureFromWindow(win)
  const result = await measureAllCases({ window: win, measure, env: { SMARTSSH_MEASURE: '1' }, ...offline })

  assert.equal(result.enabled, true)
  assert.equal(result.measurements.length, 3)
  for (const [index, caseId] of CASE_IDS.entries()) {
    const m = result.measurements[index]
    const spec = CASE_SPEC[caseId]
    assert.equal(m.case, caseId)
    assert.equal(m.measured, true, `${caseId} must be measured, got ${m.measurementNote}`)
    assert.equal(m.declared, false)
    assert.equal(m.dprSource, 'runtime')
    assert.ok(!Object.hasOwn(m, 'measurementNote'), `${caseId} must not carry a fallback note`)
    assert.equal(m.devicePixelRatio, 1.25)
    // Contract: the geometry that was measured is within 2 CSS px of the case geometry.
    assert.ok(Math.abs(m.window.wCss - spec.window.wCss) <= 2, `${caseId} wCss ${m.window.wCss} vs ${spec.window.wCss}`)
    assert.ok(Math.abs(m.window.hCss - spec.window.hCss) <= 2, `${caseId} hCss ${m.window.hCss} vs ${spec.window.hCss}`)
    assert.deepEqual(m.window, { wCss: spec.window.wCss, hCss: spec.window.hCss, dpr: 1.25 })
  }
  // One resize per case, plus the restore -- the window really was moved, then put back.
  assert.deepEqual(win.state.calls, [[683, 512], [911, 512], [1280, 900], [683, 512]])
  assert.equal(result.restored.ok, true)
  assert.deepEqual(readContentSize(win), { wCss: 683, hCss: 512 })
  // The renderer was asked once per case, in order, and the reported size is what it saw.
  assert.deepEqual(measure.calls, [...CASE_IDS])
  assert.deepEqual(result.stops.map(s => s.actual), CASE_IDS.map(id => ({
    wCss: CASE_SPEC[id].window.wCss, hCss: CASE_SPEC[id].window.hCss,
  })))
})

t('the tolerance is the writer tolerance: exactly 2px still counts, 2.01px is not the case geometry', async () => {
  assert.equal(RESIZE_TOLERANCE_CSS, VIEWPORT_TOLERANCE_CSS)
  const onEdge = mockWindow({ offset: { wCss: RESIZE_TOLERANCE_CSS, hCss: -RESIZE_TOLERANCE_CSS } })
  const ok = await measureAllCases({ window: onEdge, measure: measureFromWindow(onEdge), env: { SMARTSSH_MEASURE: '1' }, ...offline })
  assert.deepEqual(ok.measurements.map(m => m.measured), [true, true, true])

  const beyond = mockWindow({ offset: { wCss: RESIZE_TOLERANCE_CSS + 0.01, hCss: 0 } })
  const clock = fakeClock(600)
  const refused = await measureAllCases({
    window: beyond, measure: measureFromWindow(beyond), env: { SMARTSSH_MEASURE: '1' },
    timeoutMs: 1200, pollMs: 100, now: clock.now, delay: clock.delay, ...offline,
  })
  assert.deepEqual(refused.measurements.map(m => m.measured), [false, false, false])
  for (const m of refused.measurements) {
    assert.equal(m.dprSource, 'CASE_SPEC')
    assert.match(m.measurementNote, /did not take effect/)
  }
})

t('an environment without resize support falls back to declared geometry with the reason, never a fake measured', async () => {
  const win = mockWindow({ resizeCapable: false })
  const result = await measureAllCases({ window: win, measure: measureFromWindow(win), env: { SMARTSSH_MEASURE: '1' }, ...offline })
  assert.equal(result.measurements.length, 3)
  for (const [index, caseId] of CASE_IDS.entries()) {
    const m = result.measurements[index]
    const spec = CASE_SPEC[caseId]
    assert.equal(m.measured, false)
    assert.equal(m.declared, true)
    assert.equal(m.dprSource, 'CASE_SPEC')
    assert.deepEqual(m.window, spec.window)
    assert.deepEqual(m.viewport, spec.viewport)
    assert.match(m.measurementNote, /window resize is unsupported/)
    assert.match(m.measurementNote, /declared geometry/)
  }
  assert.deepEqual(result.stops.map(s => s.resized), [false, false, false])
  assert.equal(result.stops[0].code, 'unsupported')
})

t('a headless window that ignores setContentSize is reported as not-applied, with the size it really had', async () => {
  const win = mockWindow({ apply: false, initial: { wCss: 1024, hCss: 768 } })
  const clock = fakeClock(600)
  const result = await measureAllCases({
    window: win,
    measure: () => assert.fail('no viewport may be read for a window that never took the size'),
    env: { SMARTSSH_MEASURE: '1' },
    timeoutMs: 1200,
    pollMs: 100,
    now: clock.now,
    delay: clock.delay,
    ...offline,
  })
  assert.deepEqual(result.stops.map(s => s.code), ['not-applied', 'not-applied', 'not-applied'])
  for (const [index, caseId] of CASE_IDS.entries()) {
    const m = result.measurements[index]
    assert.equal(m.measured, false)
    assert.equal(m.declared, true)
    assert.equal(m.dprSource, 'CASE_SPEC')
    assert.match(m.measurementNote, new RegExp(`window resize to ${CASE_SPEC[caseId].window.wCss}x${CASE_SPEC[caseId].window.hCss} did not take effect`))
    assert.match(m.measurementNote, /content size is 1024x768/)
  }
  // It still tried to restore: the original size was the one it never left.
  assert.equal(result.restored.ok, true)
  assert.deepEqual(readContentSize(win), { wCss: 1024, hCss: 768 })
})

t('a host that clamps the window to the screen work area cannot produce a measured case', async () => {
  const win = mockWindow({ clamp: { wCss: 1280, hCss: 720 } })
  const clock = fakeClock(600)
  const result = await measureAllCases({
    window: win, measure: measureFromWindow(win), env: { SMARTSSH_MEASURE: '1' },
    timeoutMs: 1200, pollMs: 100, now: clock.now, delay: clock.delay, ...offline,
  })
  // 683x512 and 911x512 fit; 900-high-split is clamped to 1280x720 and must stay declared.
  assert.deepEqual(result.measurements.map(m => m.measured), [true, true, false])
  const split = result.measurements[2]
  assert.equal(split.window.wCss, 1280)
  assert.equal(split.window.hCss, 900) // declared geometry, not the clamped window
  assert.match(split.measurementNote, /did not take effect: the content size is 1280x720/)
})

t('a renderer seeing a different window is not measured, even after a successful resize', async () => {
  const win = mockWindow()
  // Layout has not settled: the renderer still reports the previous geometry.
  const measure = measureFromWindow(win, { override: () => ({
    measuredViewport: { wCss: 1280, hCss: 900, devicePixelRatio: 1.25, rows: 24, cols: 78, heightPx: 432, cellHeightPx: 18 },
  }) })
  const result = await measureAllCases({ window: win, measure, env: { SMARTSSH_MEASURE: '1' }, ...offline })
  assert.deepEqual(result.measurements.map(m => m.measured), [false, false, true])
  assert.match(result.measurements[0].measurementNote, /runtime window 1280x900 is not case 683x512/)
  assert.match(result.measurements[1].measurementNote, /runtime window 1280x900 is not case 911x512/)
  assert.equal(result.measurements[2].measured, true)
})

t('a reading that throws is a reason, not a fabricated measurement, and the sweep still restores the window', async () => {
  const win = mockWindow()
  const measure = async (caseId) => {
    if (caseId === '911x512') throw new Error('renderer went away')
    const [wCss, hCss] = win.getContentSize()
    return { measuredViewport: { wCss, hCss, devicePixelRatio: 2, rows: 24, cols: 78, heightPx: 432, cellHeightPx: 18 } }
  }
  const result = await measureAllCases({ window: win, measure, env: { SMARTSSH_MEASURE: '1' }, ...offline })
  assert.deepEqual(result.measurements.map(m => m.measured), [true, false, true])
  assert.match(result.measurements[1].measurementNote, /reading the runtime viewport of 911x512 failed: renderer went away/)
  assert.equal(result.restored.ok, true)
  assert.deepEqual(readContentSize(win), { wCss: 683, hCss: 512 })
})

t('a missing measurement hook is declared with its own reason instead of borrowing a verdict', async () => {
  const win = mockWindow()
  const result = await measureAllCases({ window: win, env: { SMARTSSH_MEASURE: '1' }, ...offline })
  assert.deepEqual(result.measurements.map(m => m.measured), [false, false, false])
  for (const m of result.measurements) {
    assert.match(m.measurementNote, /the host has no runtime measurement hook, so no viewport was read/)
  }
})

t('a destroyed window is not resized and every case stays declared', async () => {
  const win = mockWindow()
  win.state.destroyed = true
  const result = await measureAllCases({ window: win, measure: measureFromWindow(win), env: { SMARTSSH_MEASURE: '1' }, ...offline })
  assert.deepEqual(win.state.calls, [])
  assert.deepEqual(result.measurements.map(m => m.measured), [false, false, false])
  assert.match(result.measurements[0].measurementNote, /the window is destroyed/)
  assert.equal(result.restored.ok, false)
  assert.match(result.restored.note, /destroyed/)
})

t('measurement mode off never touches the window and returns no measurements', async () => {
  const win = mockWindow()
  const result = await measureAllCases({ window: win, measure: measureFromWindow(win), env: {}, ...offline })
  assert.equal(result.enabled, false)
  assert.deepEqual(result.measurements, [])
  assert.deepEqual(win.state.calls, [])
})

t('an invalid SMARTSSH_MEASURE_CASE resizes nothing and reports why', async () => {
  const win = mockWindow()
  const result = await measureAllCases({
    window: win, measure: measureFromWindow(win),
    env: { SMARTSSH_MEASURE: '1', SMARTSSH_MEASURE_CASE: 'nope' }, ...offline,
  })
  assert.equal(result.enabled, true)
  assert.deepEqual(result.measurements, [])
  assert.match(result.note, /SMARTSSH_MEASURE_CASE must be one of/)
  assert.deepEqual(win.state.calls, [])
})

t('the live armed state is required; it is never assumed', async () => {
  await assert.rejects(
    () => measureAllCases({ window: mockWindow(), measure: () => ({}), env: { SMARTSSH_MEASURE: '1' } }),
    /requires the live armed state/,
  )
})

t('the selection narrows the real sweep too: one case, one resize, one restore', async () => {
  const win = mockWindow()
  const result = await measureAllCases({
    window: win, measure: measureFromWindow(win),
    env: { SMARTSSH_MEASURE: '1', SMARTSSH_MEASURE_CASE: '900-high-split' }, ...offline,
  })
  assert.deepEqual(result.measurements.map(m => [m.case, m.measured]), [['900-high-split', true]])
  assert.deepEqual(win.state.calls, [[1280, 900], [683, 512]])
})

t('resizeWindowTo reports the window it actually got, not the window it asked for', async () => {
  const win = mockWindow()
  const ok = await resizeWindowTo(win, { caseId: '911x512', wCss: 911, hCss: 512 })
  assert.deepEqual(ok, { ok: true, code: 'resized', actual: { wCss: 911, hCss: 512 }, note: '' })
  assert.deepEqual(readContentSize(win), { wCss: 911, hCss: 512 })
  const none = await resizeWindowTo(null, { wCss: 911, hCss: 512 })
  assert.equal(none.ok, false)
  assert.equal(none.code, 'unsupported')
  assert.match(none.note, /no window was supplied/)
})

t('sweepWindowCases restores the original size even when the stop hook throws', async () => {
  const win = mockWindow({ initial: { wCss: 800, hCss: 600 } })
  await assert.rejects(
    () => sweepWindowCases({
      window: win,
      cases: [{ caseId: '683x512', wCss: 683, hCss: 512 }],
      onStop: () => { throw new Error('capture exploded') },
    }),
    /capture exploded/,
  )
  assert.deepEqual(readContentSize(win), { wCss: 800, hCss: 600 })
})

t('the three measured cases pass the unchanged judge with live measurements: 3/3', async () => {
  const win = mockWindow()
  const result = await measureAllCases({ window: win, measure: measureFromWindow(win), env: { SMARTSSH_MEASURE: '1' }, ...offline })
  // The armed coverage rule (core/armedCoverage.mjs) demands an armed case or a stated waiver; this
  // test is about geometry, so it declares the waiver instead of faking an armed token.
  const document = writeMetrics({
    build,
    cases: result.measurements.map(decorate),
    armedWaived: { reason: 'geometry test: no token is armed here; armed coverage is judged in metrics-evidence.test.mjs' },
  })
  const run = runJudge(document)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /live measurements: 3\/3/)
  assert.match(run.stdout, /0 fail/)
  assert.doesNotMatch(run.stdout, /no live measurement/)
  assert.doesNotMatch(run.stdout, /JUDGE FAIL/)
})

t('a fully fallen-back sweep still fails the unchanged judge: no fabricated 3/3', async () => {
  // The judge threshold is not lowered for the new sweep path: if every resize fell back, the file
  // is a declared-only document and metrics-check exits 2 naming the missing live measurement.
  const win = mockWindow({ resizeCapable: false })
  const result = await measureAllCases({ window: win, measure: measureFromWindow(win), env: { SMARTSSH_MEASURE: '1' }, ...offline })
  const document = writeMetrics({ build, cases: result.measurements.map(decorate) })
  const run = runJudge(document)
  assert.equal(run.status, 2, run.stdout + run.stderr)
  assert.match(run.stdout, /live measurements: 0\/3/)
  assert.match(run.stdout, /no live measurement/)
  assert.match(run.stdout, /JUDGE FAIL: at least one case is a live measurement \(measured:true\)/)
})

t('the sweep drives the real writer to 3/3 on disk, and stop() keeps it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-live-measure-3of3-sweep-'))
  try {
    const file = join(dir, 'data', 'metrics.json')
    const win = mockWindow()
    const svc = createProposalService({
      // What the app does in the renderer: no proposal, no token, just the live window.
      buffer: () => ({
        rows: 1, cols: 80, cursorX: 3, baseY: 0, viewportY: 0,
        altScreen: false, selection: false,
        getLine: () => ({ translateToString: () => 'tok' }),
      }),
      intervalMs: 0,
      schedule: false,
      metrics: true,
      metricsPath: file,
      build,
      // The armed coverage rule (core/armedCoverage.mjs) needs an armed case or a stated reason.
      // This test drives geometry only — no token is ever set — so it declares the waiver the
      // product already supports; the armed path is judged in verify/metrics-evidence.test.mjs.
      armedWaived: 'live-measure-3of3 proves the resize sweep yields 3/3 live measurements; no token is armed in this fixture, and the armed path is proven in metrics-evidence.test.mjs',
      // measureSmartSSHCase in the app: report the window this renderer is actually in.
      measurement: () => {
        const [wCss, hCss] = win.getContentSize()
        return { measuredViewport: { wCss, hCss, devicePixelRatio: 1.25, rows: 24, cols: 78, heightPx: 432, cellHeightPx: 18 } }
      },
    })

    svc.tick()
    // The window opens at the default case geometry, so that one case is already real evidence.
    assert.equal(countLive(parseMetrics(readFileSync(file, 'utf8')).metrics), 1)

    // The main process now moves the window through the three cases; the writer keeps ticking.
    const plan = measurementPlan({ SMARTSSH_MEASURE: '1' })
    const sweep = await sweepWindowCases({
      window: win,
      cases: plan.cases,
      onStop: () => { svc.tick() },
    })
    assert.deepEqual(sweep.stops.map(s => s.resized), [true, true, true])

    // Back at the original geometry the writer still reports all three: evidence is not a cache.
    svc.tick()
    const live = parseMetrics(readFileSync(file, 'utf8')).metrics
    assert.equal(countLive(live), 3)
    assert.deepEqual(live.cases.map(c => [c.case, c.measured, c.dprSource]), [
      ['683x512', true, 'runtime'],
      ['911x512', true, 'runtime'],
      ['900-high-split', true, 'runtime'],
    ])
    for (const c of live.cases) {
      assert.deepEqual(c.window, { wCss: CASE_SPEC[c.case].window.wCss, hCss: CASE_SPEC[c.case].window.hCss, dpr: 1.25 })
    }

    svc.stop()
    const afterStop = parseMetrics(readFileSync(file, 'utf8')).metrics
    assert.equal(countLive(afterStop), 3)

    // The shipped judge, on the file the sweep produced, exactly as CI runs it.
    const judge = spawnSync(process.execPath, [check, '--metrics', file, '--exe-sha', build.sha256], { encoding: 'utf8' })
    assert.equal(judge.status, 0, judge.stdout + judge.stderr)
    assert.match(judge.stdout, /live measurements: 3\/3/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- stop confirmation (t_b10bd9b5)

/**
 * The field flake: while the window sits at 1280x900 the terminal briefly has no layout --
 * `xterm.rows` is 0 and the content rect is 0px high -- so `measureSmartSSHCase()` answers with a
 * reason and no viewport. `blindReads` is how many reads stay blind at that geometry before
 * layout recovers (Infinity = it never does). The measurement is otherwise honest: it reports the
 * window it can really see.
 */
function splitStopMeasure (win, { blindReads = Infinity, dpr = 1 } = {}) {
  let remaining = blindReads
  const reads = []
  const measure = (caseId) => {
    const [wCss, hCss] = win.getContentSize()
    reads.push({ caseId, wCss, hCss })
    if (wCss === 1280 && hCss === 900 && remaining > 0) {
      remaining--
      return { measurementNote: 'the terminal had no layout at this stop (content rect height is 0)' }
    }
    const rows = Math.max(1, Math.round((hCss - 76) / 17.33))
    return {
      measuredViewport: { wCss, hCss, devicePixelRatio: dpr, rows, cols: 177, heightPx: rows * 17.33, cellHeightPx: 17.33 },
    }
  }
  measure.reads = reads
  return measure
}

/** The writer, wired the way the app wires it: metrics on, no token, the live window as the source. */
function measureService (file, measure) {
  return createProposalService({
    buffer: () => ({
      rows: 1, cols: 80, cursorX: 3, baseY: 0, viewportY: 0,
      altScreen: false, selection: false,
      getLine: () => ({ translateToString: () => 'tok' }),
    }),
    intervalMs: 0,
    schedule: false,
    metrics: true,
    metricsPath: file,
    build,
    armedWaived: 'resize-sweep stop tests: no token is armed here; armed coverage is judged in metrics-evidence.test.mjs',
    measurement: measure,
  })
}

t('the tick-only sweep loses the split stop when the terminal has no layout (the field flake, reproduced)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-sweep-flake-'))
  try {
    const file = join(dir, 'data', 'metrics.json')
    const win = mockWindow()
    const svc = measureService(file, splitStopMeasure(win))
    svc.tick()
    // What v1.0.253 did: the sweep only resized the window, and the 120ms poll had to hit each
    // stop by luck. One blind tick at the third stop was enough to lose the case.
    const plan = measurementPlan({ SMARTSSH_MEASURE: '1' })
    await sweepWindowCases({ window: win, cases: plan.cases, onStop: () => { svc.tick() } })
    svc.tick()
    // Teardown flush: this is the file an acceptance run reads (the 1s heartbeat is not due yet).
    svc.stop()
    const live = parseMetrics(readFileSync(file, 'utf8')).metrics
    assert.equal(countLive(live), 2)
    assert.deepEqual(live.cases.map(c => [c.case, c.measured]), [
      ['683x512', true],
      ['911x512', true],
      ['900-high-split', false],
    ])
    // ...and the reason on the case is the window *after* the sweep restored it, so the stop's
    // own failure left no trace. This sentence is the observability defect the card names.
    assert.match(live.cases[2].measurementNote, /runtime window 683x512 is not case 900-high-split/)
    svc.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('the sweep asks the renderer at each stop and retries: a momentarily blind stop still measures 3/3', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-sweep-stop-'))
  try {
    const file = join(dir, 'data', 'metrics.json')
    const win = mockWindow()
    const svc = measureService(file, splitStopMeasure(win, { blindReads: 3 }))
    svc.tick()
    const plan = measurementPlan({ SMARTSSH_MEASURE: '1' })
    const sweep = await sweepWindowCases({
      window: win,
      cases: plan.cases,
      onStop: ({ caseId }) => measureAtStop({
        caseId,
        read: attempt => svc.measureNow(caseId, { attempt }),
        retryMs: 1,
        delay: async () => {},
      }),
    })
    assert.deepEqual(sweep.stops.map(s => s.resized), [true, true, true])
    const split = sweep.stops[2]
    assert.equal(split.reading.measured, true)
    // Three blind reads, then the layout came back: the retry is what saved the case.
    assert.equal(split.reading.attempts, 4)
    assert.equal(split.reading.note, '')

    svc.tick()
    // Teardown flush: the acceptance run's file is written here, so the flush is part of the case.
    svc.stop()
    const live = parseMetrics(readFileSync(file, 'utf8')).metrics
    assert.equal(countLive(live), 3)
    assert.deepEqual(live.cases.map(c => [c.case, c.measured, c.dprSource]), [
      ['683x512', true, 'runtime'],
      ['911x512', true, 'runtime'],
      ['900-high-split', true, 'runtime'],
    ])
    const judge = spawnSync(process.execPath, [check, '--metrics', file, '--exe-sha', build.sha256], { encoding: 'utf8' })
    assert.equal(judge.status, 0, judge.stdout + judge.stderr)
    assert.match(judge.stdout, /live measurements: 3\/3/)
    svc.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('a stop that never gets a reading keeps the stop reason, and later ticks cannot overwrite it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-sweep-stop-reason-'))
  try {
    const file = join(dir, 'data', 'metrics.json')
    const win = mockWindow()
    const svc = measureService(file, splitStopMeasure(win, { blindReads: Infinity }))
    svc.tick()
    const plan = measurementPlan({ SMARTSSH_MEASURE: '1' })
    const sweep = await sweepWindowCases({
      window: win,
      cases: plan.cases,
      onStop: ({ caseId }) => measureAtStop({
        caseId,
        read: attempt => svc.measureNow(caseId, { attempt }),
        attempts: 4,
        retryMs: 1,
        delay: async () => {},
      }),
    })
    const split = sweep.stops[2]
    assert.equal(split.reading.measured, false)
    assert.equal(split.reading.attempts, 4)
    assert.match(split.reading.note, /sweep stop reading for 900-high-split \(attempt 4\)/)
    assert.match(split.reading.note, /the terminal had no layout at this stop/)
    // The sweep put the window back; every later tick sees 683x512.
    assert.deepEqual(readContentSize(win), { wCss: 683, hCss: 512 })
    svc.tick()
    // The flush is where the last tick wins the file: that is exactly how the field note
    // ("runtime window 683x512 is not case 900-high-split") replaced the stop's own reason.
    svc.stop()
    const live = parseMetrics(readFileSync(file, 'utf8')).metrics
    const declared = live.cases[2]
    assert.equal(countLive(live), 2)
    assert.equal(declared.measured, false)
    assert.equal(declared.declared, true)
    assert.equal(declared.dprSource, 'CASE_SPEC')
    assert.match(declared.measurementNote, /sweep stop reading for 900-high-split \(attempt 4\)/)
    assert.match(declared.measurementNote, /the terminal had no layout at this stop/)
    assert.doesNotMatch(declared.measurementNote, /683x512 is not case 900-high-split/)
    // No threshold moved and no case was relabelled: the judge still sees two live cases.
    const judge = spawnSync(process.execPath, [check, '--metrics', file, '--exe-sha', build.sha256], { encoding: 'utf8' })
    assert.match(judge.stdout, /live measurements: 2\/3/)
    assert.doesNotMatch(judge.stdout, /live measurements: 3\/3/)
    svc.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Reverse mutants: each guard below must be the only thing standing between the suite and a red
 * run. The child runs this same file with one source line defused, so a guard that silently stops
 * guarding is caught here instead of by an acceptance run months later.
 */
function runWithMutant (target, from, to, expectFail) {
  const original = readFileSync(target, 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-stop-mutant-'))
  const backup = join(dir, 'original.txt')
  writeFileSync(backup, original)
  try {
    const mutated = original.replace(from, to)
    // A mutation that does not apply proves nothing: fail loudly instead of passing vacuously.
    assert.notEqual(mutated, original, `the mutant did not apply to ${target}`)
    writeFileSync(target, mutated)
    const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      encoding: 'utf8',
      cwd: process.cwd(),
      env: { ...process.env, SMARTSSH_SKIP_MUTANTS: '1' },
    })
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
    assert.notEqual(run.status, 0, `mutant must turn the suite red:\n${output}`)
    assert.match(output, expectFail)
  } finally {
    writeFileSync(target, readFileSync(backup, 'utf8'))
    assert.equal(readFileSync(target, 'utf8'), original, `${target} must be restored byte for byte`)
    rmSync(dir, { recursive: true, force: true })
  }
}

t('a later tick cannot overwrite the stop reason: removing the guard turns the suite red', () => {
  if (process.env.SMARTSSH_SKIP_MUTANTS === '1') return
  runWithMutant(
    fileURLToPath(new URL('../app/proposalService.mjs', import.meta.url)),
    'if (stop && next.measured !== true) next = { ...next, measurementNote: stopNote(id, stop) }',
    'if (false && stop && next.measured !== true) next = { ...next, measurementNote: stopNote(id, stop) }',
    /FAIL {2}a stop that never gets a reading keeps the stop reason/,
  )
})

t('the stop really retries: capping the budget at one attempt turns the suite red', () => {
  if (process.env.SMARTSSH_SKIP_MUTANTS === '1') return
  runWithMutant(
    fileURLToPath(new URL('../app/measureWindow.mjs', import.meta.url)),
    'for (let attempt = 1; attempt <= budget; attempt++) {',
    'for (let attempt = 1; attempt <= 1; attempt++) {',
    /FAIL {2}the sweep asks the renderer at each stop and retries/,
  )
})

t('the stop retry has a bounded budget and reports every attempt it made', async () => {
  let calls = 0
  const delays = []
  const failed = await measureAtStop({
    caseId: '900-high-split',
    attempts: 3,
    retryMs: 50,
    delay: async ms => { delays.push(ms) },
    read: attempt => { calls++; return { measured: false, note: `blind read ${attempt}` } },
  })
  assert.equal(calls, 3)
  assert.deepEqual(delays, [50, 50])
  assert.equal(failed.measured, false)
  assert.equal(failed.attempts, 3)
  assert.equal(failed.note, 'blind read 3')

  const ok = await measureAtStop({
    caseId: '683x512',
    attempts: 5,
    delay: async () => {},
    read: () => ({ measured: true, measuredViewport: { wCss: 683, hCss: 512 } }),
  })
  assert.deepEqual(ok, { measured: true, measuredViewport: { wCss: 683, hCss: 512 }, note: '', attempts: 1 })

  // A read that throws is an attempt with a reason, not an abort.
  const threw = await measureAtStop({
    caseId: '683x512', attempts: 2, retryMs: 1, delay: async () => {},
    read: () => { throw new Error('renderer went away') },
  })
  assert.equal(threw.attempts, 2)
  assert.match(threw.note, /renderer went away/)
})

// ---------------------------------------------------------------- wiring (a green module proves nothing)

/** Source with CRLF folded: the Windows runner checks out CRLF, the assertions are about tokens. */
function readRepoFile (relative) {
  return readFileSync(fileURLToPath(new URL('../../' + relative, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
}

t('the shipped app actually asks the renderer at a stop (wiring, not just the module)', () => {
  const main = readRepoFile('app/lib/window.ts')
  // The sweep passes a stop hook that goes through the bounded retry, and the retry reads through
  // the IPC round trip. A module that can retry is not a fix until the app calls it.
  assert.match(main, /measureAtStop/)
  assert.match(main, /sweepWindowCases\(\{[\s\S]{0,400}?onStop:/)
  assert.match(main, /read: \(attempt: number\) => this\.askRendererToMeasure\(caseId, attempt\)/)
  assert.match(main, /webContents\.send\('smartssh-measure-read'/)
  assert.match(main, /this\.on\('smartssh-measure-reading'/)

  const renderer = readRepoFile('tabby-terminal/src/api/baseTerminalTab.component.ts')
  // The tab subscribes to the host's read requests and answers with the service's own reading.
  assert.match(renderer, /this\.hostApp\.measurementReadRequest\$\.subscribe/)
  assert.match(renderer, /service\.measureNow\(request\.caseId/)
  assert.match(renderer, /this\.hostApp\.sendMeasurementReading\(reply\)/)
  // A read that cannot happen says why instead of handing back a silent {}.
  assert.match(renderer, /the terminal has no layout yet/)

  const hostApi = readRepoFile('tabby-core/src/api/hostApp.ts')
  assert.match(hostApi, /measurementReadRequest\$/)
  assert.match(hostApi, /sendMeasurementReading/)

  const electronHost = readRepoFile('tabby-electron/src/services/hostApp.service.ts')
  assert.match(electronHost, /ipcRenderer\.on\('smartssh-measure-read'/)
  assert.match(electronHost, /ipcRenderer\.send\('smartssh-measure-reading'/)
})

t('the sweep\u2019s stop hook is not decoration: deleting it turns the wiring test red', () => {
  if (process.env.SMARTSSH_SKIP_MUTANTS === '1') return
  runWithMutant(
    fileURLToPath(new URL('../../app/lib/window.ts', import.meta.url)),
    'onStop: ({ caseId }) => measureAtStop({',
    'onStopDisabled: ({ caseId }) => measureAtStop({',
    /FAIL {2}the shipped app actually asks the renderer at a stop/,
  )
})

// The single runner: every assertion above has run by the time the exit code is decided.
for (const [name, fn] of tests) {
  try {
    await fn()
    console.log('PASS  ' + name)
  } catch (error) {
    fails++
    console.error('FAIL  ' + name, error)
  }
}

process.exitCode = fails ? 1 : 0
