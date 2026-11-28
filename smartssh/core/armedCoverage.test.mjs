// contract: v54
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildMeasurement } from '../app/proposalService.mjs'
import { ARMED_API, armedCoverageLine, armedWaiverReason, countArmedCases, detectArmedCapability, judgeArmedCoverage } from './armedCoverage.mjs'
import { CASE_IDS, judgeMetrics, parseMetrics } from './metrics.mjs'
import { writeMetrics } from './metricsWriter.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const check = join(root, 'smartssh/core/metrics-check.mjs')
const sha = 'a'.repeat(64)
const build = { version: 'test', commit: 'abcd123', sha256: sha }
const reason = 'armed path out of scope: acceptance run pushes no relay token'
const rule = 'armed coverage is exercised (>=1 armed case or an explicit waiver)'
const liveId = '900-high-split'
const measuredViewport = { wCss: 1280, hCss: 900, devicePixelRatio: 1, rows: 18, cols: 150, heightPx: 380, cellHeightPx: 21 }

let total = 0
let f = 0
function t (name, fn) {
  total++
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (error) {
    f++
    console.log(`FAIL  ${name} :: ${error.message}`)
  }
}

function withTemp (fn) {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-armed-coverage-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function documentText (armedWaived, armedId) {
  const cases = CASE_IDS.map(id => {
    const armed = id === armedId
    const gateReason = armed ? 'clean' : 'token_empty'
    return {
      ...buildMeasurement(id, { armed, gateReason, state: 'offline', measuredViewport: id === liveId ? measuredViewport : undefined }),
      trust: armed ? 'propose' : 'watch',
      gate: 'clean',
      gateReason,
      autoRun: 'off',
      barMountedWhenNoProposal: false,
    }
  })
  return writeMetrics({ build, cases, armedWaived })
}

function runJudge (text) {
  return withTemp(dir => {
    const file = join(dir, 'metrics.json')
    writeFileSync(file, text)
    const run = spawnSync(process.execPath, [check, '--metrics', file, '--exe-sha', sha], { encoding: 'utf8' })
    assert.ifError(run.error)
    return run
  })
}

const unwaived = parseMetrics(documentText()).metrics
const coverageLines = stdout => stdout.split(/\r?\n/).filter(line => line.startsWith('armed coverage:'))

t('all-unarmed valid metrics fail the coverage rule and CLI with one standalone diagnostic', () => {
  const result = judgeArmedCoverage(unwaived)
  assert.equal(result.name, rule)
  assert.equal(result.status, 'FAIL')
  assert.equal(result.detail, 'armed coverage: 0/3 cases armed (armed>=1 required) no armed case: every case is unarmed and armedWaived.reason is not set')
  assert.deepEqual(judgeMetrics(unwaived, build).filter(r => r.status !== 'PASS'), [result])
  const run = runJudge(documentText())
  assert.equal(run.status, 2, run.stdout + run.stderr)
  const lines = coverageLines(run.stdout)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^armed coverage: 0\/3 cases armed \(armed>=1 required\).*no armed case/)
})

t('all-unarmed metrics with an explicit reason pass the judge and CLI', () => {
  const text = documentText({ reason })
  const { metrics } = parseMetrics(text)
  const line = `armed coverage: 0/3 cases armed (explicitly waived:${reason})`
  assert.deepEqual(judgeArmedCoverage(metrics), { name: rule, status: 'PASS', detail: line })
  const run = runJudge(text)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.deepEqual(coverageLines(run.stdout), [line])
})

t('a second waiver passes and folds tabs and newlines onto one line', () => {
  const doc = { ...unwaived, armedWaived: { reason: '  fixture-only:\n\t  relay disabled  ' } }
  assert.equal(armedWaiverReason(doc), 'fixture-only: relay disabled')
  assert.deepEqual(judgeArmedCoverage(doc), {
    name: rule, status: 'PASS', detail: 'armed coverage: 0/3 cases armed (explicitly waived:fixture-only: relay disabled)',
  })
})

t('malformed waivers cannot satisfy armed coverage', () => {
  for (const armedWaived of [{}, { reason: '' }, { reason: '   ' }, 'because', { reason: 42 }, [{ reason }]]) {
    const result = judgeArmedCoverage({ ...unwaived, armedWaived })
    assert.equal(result.status, 'FAIL')
    assert.match(result.detail, /no armed case: .* \(armedWaived carries no non-empty reason\)$/)
  }
})

t('one of three cases armed satisfies coverage without a waiver', () => {
  const { metrics } = parseMetrics(documentText(undefined, liveId))
  const line = 'armed coverage: 1/3 cases armed (armed>=1 required)'
  assert.equal(countArmedCases(metrics), 1)
  assert.equal(armedCoverageLine(metrics), line)
  assert.deepEqual(judgeArmedCoverage(metrics), { name: rule, status: 'PASS', detail: line })
  assert.deepEqual(judgeMetrics(metrics, build).filter(r => r.status !== 'PASS'), [])
  assert.equal(countArmedCases({ cases: [null, { trustVisible: { armed: 'true' } }, { armed: true }] }), 0)
  assert.equal(countArmedCases({ cases: 3 }), 0)
})

t('capability detection records callers and declarations once and stays inside allowed source directories', () => {
  withTemp(dir => {
    const files = {
      'tabby-terminal/src/z.mts': `other()\nclient.${ARMED_API} ('fixture'); ${ARMED_API} ()\n`,
      'smartssh/a.mjs': `  ${ARMED_API} (value) {}\n`,
      'tabby-ssh/src/unrelated.js': `client.${ARMED_API}Enabled()\n`,
      'smartssh/node_modules/dependency/index.js': `client.${ARMED_API}()`,
      'smartssh/core/fixture.test.mjs': `assert.match(failure, /no armed case: the product exposes ${ARMED_API}/)\n`,
      'app/dist/packed.cjs': `client.${ARMED_API}()`,
      'app/notes.txt': `${ARMED_API}()`,
      'tabby-terminal/outside-src.ts': `${ARMED_API}()`,
      'outside.ts': `${ARMED_API}()`,
    }
    for (const [file, text] of Object.entries(files)) {
      const path = join(dir, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text)
    }
    assert.deepEqual(detectArmedCapability(dir), {
      supported: true,
      evidence: [
        { file: 'smartssh/a.mjs', line: 1, kind: 'declaration' },
        { file: 'tabby-terminal/src/z.mts', line: 2, kind: 'caller' },
      ],
    })
    writeFileSync(join(dir, 'app', 'cap.cts'), `client.${ARMED_API}()\n`.repeat(22))
    assert.deepEqual(detectArmedCapability(dir).evidence,
      Array.from({ length: 20 }, (_, index) => ({ file: 'app/cap.cts', line: index + 1, kind: 'caller' })))
    assert.deepEqual(detectArmedCapability(join(dir, 'missing')), { supported: false, evidence: [] })
  })
})

t('the real product exposes the armed API in baseTerminalTab.component.ts', () => {
  const capability = detectArmedCapability(root)
  assert.equal(capability.supported, true)
  assert.ok(capability.evidence.some(e => e.file === 'tabby-terminal/src/api/baseTerminalTab.component.ts'))
  // The judge must quote shipped code, never its own fixture that happens to spell the API name.
  assert.deepEqual(capability.evidence.filter(e => /\.(?:test|spec)\./.test(e.file)), [])
})

const armedCapability = { supported: true, evidence: [{ file: 'app/example.mjs', line: 12, kind: 'caller' }] }
t('the all-unarmed failure names the armed API and the evidence location', () => {
  const result = judgeArmedCoverage(unwaived, armedCapability)
  assert.equal(result.status, 'FAIL')
  assert.equal(result.detail, 'armed coverage: 0/3 cases armed (armed>=1 required) no armed case: the product exposes setSmartSSHProposalToken (app/example.mjs:12 caller) but 0 of 3 cases are armed; add an armed case or set armedWaived.reason')
})

t('judgeMetrics reports armed coverage exactly once, as its first result', () => {
  const results = judgeMetrics(unwaived, build, { armedCapability })
  const expected = judgeArmedCoverage(unwaived, armedCapability)
  assert.deepEqual(results.filter(r => r.name.startsWith('armed coverage')), [expected])
  assert.deepEqual(results[0], expected)
})

const psHost = ['pwsh', 'powershell'].find(name => {
  const probe = spawnSync(name, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' })
  return !probe.error && probe.status === 0
})
if (!psHost) {
  console.log('SKIPPED  behavioural armed coverage test: no PowerShell host on PATH (pwsh / powershell)')
} else {
  t('PowerShell extracts standalone armed coverage, detects its absence, and reports no armed case', () => {
    const script = join(root, 'smartssh/verify/armed-coverage-probe.ps1')
    const run = spawnSync(psHost, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { encoding: 'utf8' })
    assert.ifError(run.error)
    assert.equal(run.status, 0, run.stdout + run.stderr)
  })
}

console.log(`\n${total - f}/${total} passed`)
process.exit(f ? 1 : 0)
