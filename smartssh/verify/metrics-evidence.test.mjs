// Service -> metrics.json -> Windows checklist judge. Exercise both honest and altered evidence.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProposalService } from '../app/proposalService.mjs'
import { CASE_IDS, countLive, judgeMetrics, parseMetrics } from '../core/metrics.mjs'
import { writeMetrics } from '../core/metricsWriter.mjs'

const check = fileURLToPath(new URL('../core/metrics-check.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'smartssh-evidence-'))
const metricsPath = join(dir, 'metrics.json')
const build = { version: 'test', commit: 'abcd123', sha256: 'f'.repeat(64) }
const liveId = '900-high-split'

function flush (token, trust, armedWaived = '') {
  const svc = createProposalService({
    build, token, trust, armedWaived, metrics: true, metricsPath, intervalMs: 0,
    buffer: { rows: 1, cursorX: 3, getLine: () => ({ translateToString: () => 'tok' }) },
    // Only the case with a complete matching runtime viewport counts as live.
    measurement: id => id !== liveId ? {} : {
      measuredViewport: { wCss: 1280, hCss: 900, devicePixelRatio: 1, rows: 20, cols: 80, cellHeightPx: 18, heightPx: 360 },
    },
  })
  svc.tick()
  svc.flushMetrics()
  const parsed = parseMetrics(readFileSync(metricsPath, 'utf8'))
  assert.equal(parsed.error, undefined)
  return parsed.metrics
}

function assertLine (doc, name, status, expected = build) {
  const result = judgeMetrics(doc, expected).find(r => r.name === name)
  assert.equal(result?.status, status, `${name}: ${result?.detail}`)
}

function checkFile (...args) {
  const run = spawnSync(process.execPath, [check, '--metrics', metricsPath, ...args], { encoding: 'utf8' })
  assert.ifError(run.error)
  return run
}

function runJudge (doc, ...args) {
  writeFileSync(metricsPath, JSON.stringify(doc))
  return checkFile(...args)
}

try {
  const doc = flush()
  assert.deepEqual(doc.cases.map(c => c.case).sort(), [...CASE_IDS].sort())
  for (const c of doc.cases) {
    assert.equal(c.trustVisible.armed, false)
    assert.equal(c.gateReason, 'token_empty')
    assertLine(doc, `${c.case} armed flag is derived from the live trust level`, 'PASS')
    const live = c.case === liveId
    assert.deepEqual([c.measured, c.declared, c.devicePixelRatio, c.dprSource],
      [live, !live, live ? 1 : 1.5, live ? 'runtime' : 'CASE_SPEC'])
  }
  // Contract v54: a per-case gate reason is not an armed-coverage waiver.
  const judged = judgeMetrics(doc, build)
  assert.equal(Object.hasOwn(doc, 'armedWaived'), false)
  assert.deepEqual(judged.filter(r => r.status !== 'PASS').map(r => [r.status, r.name]), [
    ['FAIL', 'armed coverage is exercised (>=1 armed case or an explicit waiver)'],
  ])
  assert.equal(countLive(doc), 1)
  assert.match(judged.find(r => r.name === 'live measurements are counted from measured:true only').detail, /1 live \/ 2 declared/)
  const unwaived = checkFile('--exe-sha', build.sha256)
  assert.equal(unwaived.status, 2, unwaived.stdout + unwaived.stderr)
  assert.match(unwaived.stdout, /^armed coverage: 0\/3.*no armed case/m)
  assert.match(unwaived.stdout, /^live measurements: 1\/3 \(measured:true only; declared cases excluded\)$/m)

  const reason = 'fixture: no relay token is pushed, so the armed path is out of scope'
  const waived = flush(undefined, undefined, reason)
  assert.deepEqual(waived, { ...doc, armedWaived: { reason } })
  const good = checkFile('--exe-sha', build.sha256)
  assert.equal(good.status, 0, good.stdout + good.stderr)
  assert.ok(good.stdout.split(/\r?\n/).includes(`armed coverage: 0/3 cases armed (explicitly waived:${reason})`))
  assert.match(good.stdout, /^live measurements: 1\/3 \(measured:true only; declared cases excluded\)$/m)
  console.log('PASS  one live window, two declared cases, no fabricated armed state; explicit waiver required')

  assert.equal(doc.build.sha256, build.sha256)
  const noSha = { ...build, sha256: '' }
  assert.throws(() => writeMetrics({ build: noSha, cases: doc.cases }), /build\.sha256/)
  const invalid = runJudge({ ...doc, build: noSha })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /build\.sha256/)
  const binding = 'metrics build.sha256 matches the exe under test'
  assertLine(doc, binding, 'FAIL', { ...build, sha256: 'a'.repeat(64) })
  assertLine(doc, binding, 'PASS', { ...build, sha256: build.sha256.toUpperCase() })
  assert.equal(runJudge(doc, '--exe-sha', 'bad').status, 1)
  const exe = join(dir, 'fixture.exe')
  assert.equal(runJudge(doc, '--exe', exe).status, 1)
  writeFileSync(exe, 'hello\n')
  assert.equal(runJudge(waived, '--exe', exe).status, 2)
  const sha256 = '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03'
  const matchingExe = { ...waived, build: { ...build, sha256 } }
  assert.equal(runJudge(matchingExe, '--exe', exe).status, 0)
  assert.equal(runJudge(matchingExe, '--exe', exe, '--exe-sha', build.sha256).status, 1)
  console.log('PASS  binary identity survives writing; absent, invalid and mismatched hashes fail')

  const forged = structuredClone(doc)
  forged.cases[0].trustVisible.armed = true
  const derived = `${forged.cases[0].case} armed flag is derived from the live trust level`
  assertLine(forged, derived, 'FAIL')
  const reverse = runJudge(forged, '--exe-sha', build.sha256)
  assert.equal(reverse.status, 2, reverse.stdout + reverse.stderr)
  assert.match(reverse.stdout, /^FAIL\s+\S+ armed flag is derived from the live trust level/m)
  for (const c of flush('tok').cases) assert.equal(c.trustVisible.armed, true)
  // Never rewrite an explicit trust level to make the judge agree with the token.
  const inconsistent = flush('tok', 'watch')
  assert.equal(inconsistent.cases[0].trust, 'watch')
  assertLine(inconsistent, derived, 'FAIL')
  console.log('PASS  trusted token arms the case; flipping the unarmed flag fails the judge')

  // Rule set 2 (t_944e551c): armed=true is a claim about the TOKEN (armed() needs a non-empty,
  // trusted token), so a document that reports `token_empty`/`token_untrusted` as the reason it is
  // armed contradicts itself. Rule set 1 accepted exactly that mutant with exit 0 / 0 fail, which is
  // why the acceptance card's "the gate reason is not token_empty" claim had to be read by hand.
  const armedDoc = flush('tok')
  for (const c of armedDoc.cases) {
    assert.equal(c.trustVisible.armed, true)
    // The producer writes one value to both copies; the judge now requires that and checks it.
    assert.equal(c.trustVisible.gateReason, c.gateReason, `${c.case} records one gate reason`)
    assert.ok(!['token_empty', 'token_untrusted'].includes(c.trustVisible.gateReason), `${c.case} is armed`)
  }
  const armedRun = runJudge(armedDoc, '--exe-sha', build.sha256)
  assert.equal(armedRun.status, 0, armedRun.stdout + armedRun.stderr)
  assert.match(armedRun.stdout, /^judge rules: 2$/m)

  const armedReason = 'armed case gateReason is a real gate reason, not a token state'
  const tokenState = structuredClone(armedDoc)
  for (const c of tokenState.cases) c.trustVisible.gateReason = 'token_empty'
  const mutant = runJudge(tokenState, '--exe-sha', build.sha256)
  assert.equal(mutant.status, 2, `the mutant must be red\n${mutant.stdout}${mutant.stderr}`)
  assert.equal(mutant.stdout.match(new RegExp(`^FAIL\\s+\\S+ ${armedReason}`, 'gm'))?.length, armedDoc.cases.length,
    mutant.stdout)
  console.log('PASS  armed document passes; rewriting its visible gate reason to token_empty exits 2')

  // The chip copy is the one the human sees, but a document that edits only the case-level copy must
  // not slip through either: one gate reason, two records.
  const mirror = structuredClone(armedDoc)
  for (const c of mirror.cases) c.gateReason = 'token_untrusted'
  const mirrored = runJudge(mirror, '--exe-sha', build.sha256)
  assert.equal(mirrored.status, 2, `case-level-only edit must be red\n${mirrored.stdout}`)
  assert.match(mirrored.stdout, /^FAIL\s+\S+ armed case records one gateReason, not two disagreeing copies/m)
  console.log('PASS  a case-level-only gate reason edit is red without touching the visible copy')

  const broken = structuredClone(doc)
  const live = broken.cases.find(c => c.case === liveId)
  delete live.measured
  delete live.declared
  const xor = `${liveId} geometry source is stated exactly once (measured xor declared)`
  assertLine(broken, xor, 'FAIL')
  live.measured = live.declared = true
  assertLine(broken, xor, 'FAIL')
  live.declared = false
  delete live.devicePixelRatio
  assertLine(broken, `${liveId} live case carries real devicePixelRatio provenance`, 'FAIL')
  console.log('PASS  missing, conflicting and incomplete provenance fail the judge')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
