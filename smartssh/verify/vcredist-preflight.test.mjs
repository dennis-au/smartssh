// smartssh/verify/vcredist-preflight.test.mjs — the acceptance checklist must name a missing VC++
// runtime *before* it measures anything, and it must name it with the app's own words.
//
// Why this file exists: the measured failure (VM 210, clean Windows 11 24H2) was an exe that drew its
// splash and never drew a window, because `russh.win32-x64-msvc.node` could not load (Windows error
// 126) on an image without the VC++ 2015–2022 x64 runtime. Two entry points have to catch that, and
// both have to agree:
//   - smartssh/verify/windows-checklist.ps1  section 0, exit code 3, message with the download URL
//   - app/lib/index.ts (+ app/lib/vcredistPreflight.ts)  a dialog before any window is created
//
// The checklist used to carry a hand-copied DLL list, title and URL, with this file comparing the two
// strings. That caught drift only after someone wrote it, and left two lists to fix. It now reads
// smartssh/app/vcredistContract.mjs — which derives everything from the same vcredist.mjs the main
// process uses — so agreement is structural. What still has to be proven is that it *really* reads it:
// the behavioural half hands the script a mutated contract and requires the mutated DLL name to be the
// one reported.
//
// Parts:
//   1. static contract — the checklist's preflight precedes every measurement, carries no list of its
//      own, reads the shared contract, and the file keeps the UTF-8 BOM PowerShell 5.1 needs;
//   2. static wiring — index.ts probes before the window/app bootstrap and exits 3 when unresolved, and
//      the Electron adapter delegates to the tested loop rather than re-implementing it;
//   3. behavioural — when a PowerShell host exists, run the script for real: an isolated empty
//      directory (simulated clean image) must exit 3 and measure nothing, a directory holding the two
//      DLLs must let it through to the exe check (exit 1), a mutated contract must change the answer,
//      and an unreadable contract must exit 4. No host => SKIPPED with the reason, and the Windows run
//      on VM 210 is the evidence of record (see the task handoff), never a silent pass.
//
// Run: node smartssh/verify/vcredist-preflight.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
    EXIT_CODE_MISSING_RUNTIME,
    REDIST_DOCS_URL,
    REDIST_URL,
    RUNTIME_DLLS,
    RUNTIME_TITLE_ZH,
} from '../app/vcredist.mjs'
import { runtimeContract } from '../app/vcredistContract.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const CHECKLIST = path.join(REPO_ROOT, 'smartssh', 'verify', 'windows-checklist.ps1')
const CONTRACT = path.join(REPO_ROOT, 'smartssh', 'app', 'vcredistContract.mjs')
const INDEX_TS = path.join(REPO_ROOT, 'app', 'lib', 'index.ts')
const PREFLIGHT_TS = path.join(REPO_ROOT, 'app', 'lib', 'vcredistPreflight.ts')

const r = []
const skipped = []
const t = (name, fn) => {
    try { fn(); r.push(['PASS', name]) } catch (e) { r.push(['FAIL', name + ' :: ' + e.message]) }
}

const checklistBytes = fs.readFileSync(CHECKLIST)
const checklist = checklistBytes.toString('utf8').replace(/^\uFEFF/, '')
const indexTs = fs.readFileSync(INDEX_TS, 'utf8')
const preflightTs = fs.readFileSync(PREFLIGHT_TS, 'utf8')
const contract = runtimeContract()

function indexOfMatch (text, re, what) {
    const match = text.match(re)
    assert.ok(match, `${what} not found`)
    return match.index
}

// ------------------------------------------------------------ 1. static contract: the checklist

t('checklist keeps its UTF-8 BOM (PowerShell 5.1 would otherwise garble the Chinese message)', () => {
    assert.deepEqual([...checklistBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
})

t('preflight runs before the first measurement, not after it', () => {
    const preflight = indexOfMatch(checklist, /# ---- 0\. VC\+\+ 2015-2022 x64 runtime preflight/, 'preflight section')
    for (const [label, re] of [
        ['sha256 check', /Check "sha256"/],
        ['artifact integrity section', /# ---- 1\. artifact integrity/],
        ['portable launch', /Start-Process -FilePath/],
        ['UI metrics section', /# ---- 3\. UI measurements/],
        ['exe existence check', /FAIL  exe not found/],
    ]) {
        const at = indexOfMatch(checklist, re, label)
        assert.ok(preflight < at, `preflight must come before ${label} (preflight@${preflight}, ${label}@${at})`)
    }
})

t('the checklist carries no list, title or URL of its own (one source, not two)', () => {
    assert.ok(!/\$vcredistDlls\s*=\s*@\(\s*'/m.test(checklist), 'the DLL list is hardcoded again')
    assert.ok(!checklist.includes(RUNTIME_TITLE_ZH), 'the runtime title is hardcoded again')
    assert.ok(!checklist.includes(REDIST_URL), 'the download URL is hardcoded again')
    assert.ok(!checklist.includes(REDIST_DOCS_URL), 'the docs URL is hardcoded again')
    for (const dll of RUNTIME_DLLS) {
        assert.ok(!checklist.includes(`'${dll}'`), `the DLL name ${dll} is spelled out in the checklist again`)
    }
})

t('the checklist reads the shared contract (node, base64, ConvertFrom-Json) and exposes the seam', () => {
    assert.match(checklist, /\[string\]\$ContractScript/, 'the self-test seam parameter is missing')
    assert.match(checklist, /if \(-not \$ContractScript\) \{\s*\r?\n\s*\$ContractScript = Join-Path \$PSScriptRoot/, 
        'the default contract path must be resolved in the body: PowerShell 5.1 leaves $PSScriptRoot empty in parameter defaults')
    const paramBlock = checklist.slice(checklist.indexOf('param('), checklist.indexOf('\n)', checklist.indexOf('param(')))
    assert.ok(!paramBlock.includes('Join-Path $PSScriptRoot'), '$PSScriptRoot in a parameter default fails on Windows PowerShell 5.1')
    assert.match(checklist, /& \$nodeExe \$contractPath --base64/, 'the contract is not read through node --base64')
    // A failing node writes to stderr; under ErrorActionPreference 'Stop' that aborts the script (exit 1)
    // before the exit-4 branch. The call must run with 'Continue' and be judged by $LASTEXITCODE.
    assert.match(checklist, /\$ErrorActionPreference = 'Continue'\s*\r?\n\$contractB64 = \(& \$nodeExe/, 
        'the contract call is not isolated from ErrorActionPreference=Stop')
    assert.match(checklist, /if \(\$nodeExit -ne 0 -or -not \$contractB64\)/, 'the contract call is not judged by its exit code')
    assert.match(checklist, /ConvertFrom-Json/, 'the contract JSON is not parsed')
    assert.match(checklist, /\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String/, 'base64 decoding is missing')
})

t('section 0 speaks only values taken from the contract', () => {
    for (const re of [
        /\$vcredistDlls = @\(\$contract\.dlls\)/,
        /\$vcredistTitle = \[string\]\$contract\.titleZh/,
        /\$vcredistUrl = \[string\]\$contract\.url/,
        /\$vcredistDocs = \[string\]\$contract\.docsUrl/,
        /\$vcredistExit = \[int\]\$contract\.exitCode/,
    ]) {
        assert.match(checklist, re, `preflight no longer derives a value from the contract: ${re}`)
    }
    // The exit code printed and returned is the contract's, and the card pins that value at 3.
    assert.match(checklist, /exit \$vcredistExit/)
    assert.match(checklist, /'EXIT ' \+ \$vcredistExit \+ ' = '/)
    assert.equal(contract.exitCode, EXIT_CODE_MISSING_RUNTIME)
    assert.equal(EXIT_CODE_MISSING_RUNTIME, 3)
})

t('an unreadable contract fails loudly with its own exit code instead of a wrong verdict', () => {
    const at = indexOfMatch(checklist, /FAIL     vc\+\+-runtime-contract/, 'contract failure branch')
    const exitAt = indexOfMatch(checklist, /exit 4/, 'exit 4')
    assert.ok(at < exitAt, 'the contract failure must be reported before exiting 4')
    assert.match(checklist, /nothing was measured/, 'the failure branch must say nothing was measured')
})

t('preflight has the isolated-directory seam, and announces when it is used', () => {
    assert.match(checklist, /\[string\[\]\]\$RuntimeDirs/)
    assert.match(checklist, /vc\+\+-runtime dirs override/)
})

// ------------------------------------------------------------ 2. static contract: the app side

t('main process probes the runtime before any window can be created', () => {
    const probeAt = indexOfMatch(indexTs, /const runtimePreflight = runRuntimePreflight\(\)/, 'runRuntimePreflight() call')
    for (const [label, re] of [
        ['Application construction', /new Application\(configStore\)/],
        ['app ready handler', /app\.on\('ready'/],
        ['window creation', /application\.newWindow\(/],
    ]) {
        const at = indexOfMatch(indexTs, re, label)
        assert.ok(probeAt < at, `preflight must run before ${label}`)
    }
})

t('a failed preflight is presented as a dialog and exits 3 instead of starting', () => {
    assert.match(indexTs, /presentMissingRuntime\(runtimePreflight\)/)
    assert.match(indexTs, /app\.exit\(EXIT_CODE_MISSING_RUNTIME\)/)
    const presenterAt = indexOfMatch(indexTs, /presentMissingRuntime\(runtimePreflight\)/, 'presenter call')
    const initAt = indexOfMatch(indexTs, /application\.init\(\)/, 'application.init()')
    assert.ok(presenterAt < initAt, 'the dialog must be presented before application.init()')
})

t('the Electron adapter delegates to the tested loop instead of re-implementing it', () => {
    // This is the whole point of the refactor: vcredistStartup.test.mjs can only prove the app's
    // Retry/Quit behaviour if the app runs that module's loop.
    assert.match(preflightTs, /from '\.\.\/\.\.\/smartssh\/app\/vcredistStartup\.mjs'/, 'the adapter does not import the tested module')
    assert.match(preflightTs, /resolveMissingRuntime\(\{/, 'the adapter does not call resolveMissingRuntime()')
    assert.ok(!/for \(;;\)/.test(preflightTs), 'the adapter still owns its own dialog loop')
    assert.match(preflightTs, /dialog\.showMessageBoxSync\(/, 'the adapter must show a native blocking dialog')
    assert.match(preflightTs, /shell\.openExternal\(/, 'the download button must open the official page')
    assert.match(preflightTs, /findRedistInstaller\(/, 'a drop-in installer must still be offered')
    assert.match(preflightTs, /'\/install', '\/passive', '\/norestart'/, 'the silent installer arguments changed')
    // Downloads are the user's action in a browser; the app only runs an installer the user supplied.
    assert.ok(!/https?\.get\(|fetch\(|downloadFile|net\.request/.test(preflightTs),
        'the preflight must not download and execute a binary by itself')
})

t('the simulation seam can only force a failure, never a pass', () => {
    assert.match(preflightTs, /SMARTSSH_SIMULATE_MISSING_VCRUNTIME/)
    const start = preflightTs.indexOf('SIMULATE_ENV] ===')
    assert.ok(start > 0, 'simulation branch not found')
    const branch = preflightTs.slice(start, preflightTs.indexOf('return checkRuntime({ ...target', start))
    assert.match(branch, /exists: \(\) => false/, 'the simulation must not probe the real filesystem')
    assert.match(branch, /simulated \/ 模擬/, 'a simulated run must say so in the message')
})

// ------------------------------------------------------------ 3. behavioural (needs a PS host)

function findPowerShell () {
    const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh.exe', 'pwsh'] : ['pwsh']
    for (const name of candidates) {
        const probe = spawnSync(name, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' })
        if (!probe.error && probe.status === 0) return name
    }
    return null
}

const psHost = findPowerShell()

function runChecklist (args) {
    const res = spawnSync(psHost, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', CHECKLIST,
        ...args,
    ], { encoding: 'utf8', timeout: 180_000 })
    assert.equal(res.error, undefined, `could not run ${psHost}: ${res.error?.message}`)
    return { code: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` }
}

// Same run, but keep the raw bytes: decoding with `encoding: 'utf8'` repairs some of the damage a
// wrong code page does, so a byte-level look is the only way to catch a mangled message.
function runChecklistRaw (args) {
    const res = spawnSync(psHost, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', CHECKLIST,
        ...args,
    ], { encoding: 'buffer', timeout: 180_000 })
    assert.equal(res.error, undefined, `could not run ${psHost}: ${res.error?.message}`)
    return { code: res.status, buf: Buffer.concat([res.stdout ?? Buffer.alloc(0), res.stderr ?? Buffer.alloc(0)]) }
}

if (!psHost) {
    skipped.push('behavioural preflight run: no PowerShell host on PATH (pwsh / powershell.exe)')
} else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartssh-vcredist-'))
    try {
        const empty = path.join(tmp, 'clean-image')
        const withRuntime = path.join(tmp, 'has-runtime')
        fs.mkdirSync(empty, { recursive: true })
        fs.mkdirSync(withRuntime, { recursive: true })
        for (const dll of RUNTIME_DLLS) fs.writeFileSync(path.join(withRuntime, dll), 'stub')
        const missingExe = path.join(tmp, 'no-such-exe.exe')

        // A contract that disagrees with the app on purpose: a third DLL and a title nothing else in the
        // repo contains. If the checklist still reports the app's values, it is not reading the contract.
        const MUTANT_DLL = 'smartssh-contract-probe.dll'
        const MUTANT_TITLE = '契約測試：缺 runtime'
        const mutantContract = path.join(tmp, 'mutant-contract.mjs')
        fs.writeFileSync(mutantContract, [
            'const payload = {',
            '  contract: 1,',
            "  product: 'Smart SSH',",
            `  dlls: ${JSON.stringify([...RUNTIME_DLLS, MUTANT_DLL])},`,
            `  exitCode: ${EXIT_CODE_MISSING_RUNTIME},`,
            `  titleZh: ${JSON.stringify(MUTANT_TITLE)},`,
            "  titleEn: 'contract under test',",
            `  url: ${JSON.stringify(REDIST_URL)},`,
            `  docsUrl: ${JSON.stringify(REDIST_DOCS_URL)},`,
            "  installerName: 'vc_redist.x64.exe',",
            "  dialog: { title: 'x', message: 'y', buttons: [], cancelId: 0 },",
            '}',
            "process.stdout.write(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64') + '\\n')",
        ].join('\n'), 'utf8')

        const brokenContract = path.join(tmp, 'broken-contract.mjs')
        fs.writeFileSync(brokenContract, "process.stderr.write('boom\\n')\nprocess.exit(5)\n", 'utf8')

        // The Windows-only failure mode, pinned at the byte level. Run 22 failed exactly here: PS 5.1
        // encoded the redirected stdout in the OEM code page, so '需要' left the script as '??' and the
        // en dash in "2015–2022" was best-fitted to '-'. A decoded `.includes()` cannot see that on a
        // UTF-8 host (pwsh on Linux), which is how the defect reached CI green-on-Linux/red-on-Windows.
        t('runtime message leaves the script as UTF-8 bytes (no code page can mangle it)', () => {
            const { code, buf } = runChecklistRaw([
                '-Exe', missingExe, '-ExpectedSha', '0'.repeat(64), '-RuntimeDirs', empty,
            ])
            assert.equal(code, EXIT_CODE_MISSING_RUNTIME,
                `exit ${code}, stdout bytes:\n${buf.toString('utf8')}`)
            assert.ok(buf.includes(Buffer.from(RUNTIME_TITLE_ZH, 'utf8')),
                'stdout does not carry the runtime name as UTF-8 bytes (a code page rewrote it):\n' +
                buf.toString('utf8'))
            assert.ok(!buf.includes(Buffer.from('?? Microsoft Visual C++', 'utf8')),
                'the Chinese prefix left the script as "??" — stdout is not UTF-8:\n' + buf.toString('utf8'))
        })

        t('isolated empty dir => exit 3, the runtime named, no measurement taken', () => {
            const { code, out } = runChecklist([
                '-Exe', missingExe, '-ExpectedSha', '0'.repeat(64), '-RuntimeDirs', empty,
            ])
            assert.equal(code, EXIT_CODE_MISSING_RUNTIME, `exit ${code}, output:\n${out}`)
            assert.ok(out.includes(RUNTIME_TITLE_ZH), `message lacks the runtime name:\n${out}`)
            assert.ok(out.includes(REDIST_URL), `message lacks the download URL:\n${out}`)
            assert.ok(!/sha256|MEASURE  baseline/.test(out), `a measurement happened anyway:\n${out}`)
            assert.ok(!/exe not found/.test(out), 'the exe check must not be reached first')
        })

        t('both DLLs present => preflight passes and the script moves on (exit 1, exe missing)', () => {
            const { code, out } = runChecklist([
                '-Exe', missingExe, '-ExpectedSha', '0'.repeat(64), '-RuntimeDirs', withRuntime,
            ])
            assert.equal(code, 1, `exit ${code}, output:\n${out}`)
            assert.match(out, /PASS\s+vc\+\+-runtime/)
            assert.match(out, /exe not found/)
            assert.ok(!out.includes(RUNTIME_TITLE_ZH), 'preflight message printed even though it passed')
            // The PASS detail is derived too: every contract DLL, with the directory it was found in.
            for (const dll of RUNTIME_DLLS) {
                assert.ok(out.includes(`${dll}=`), `PASS detail does not name ${dll}:\n${out}`)
            }
        })

        t('a mutated contract changes the verdict: the extra DLL is the one named', () => {
            const { code, out } = runChecklist([
                '-Exe', missingExe, '-ExpectedSha', '0'.repeat(64), '-RuntimeDirs', empty,
                '-ContractScript', mutantContract,
            ])
            assert.equal(code, EXIT_CODE_MISSING_RUNTIME, `exit ${code}, output:\n${out}`)
            assert.ok(out.includes(MUTANT_DLL), `the mutated DLL was not reported:\n${out}`)
            assert.ok(out.includes(MUTANT_TITLE), `the mutated title was not printed:\n${out}`)
            assert.ok(!out.includes(RUNTIME_TITLE_ZH), 'the app title was printed from somewhere else:\n' + out)
            assert.ok(/missing\/缺少/.test(out), `no missing line:\n${out}`)
        })

        t('an unreadable contract exits 4 (never a false "runtime missing" or a pass)', () => {
            const { code, out } = runChecklist([
                '-Exe', missingExe, '-ExpectedSha', '0'.repeat(64), '-RuntimeDirs', empty,
                '-ContractScript', brokenContract,
            ])
            assert.equal(code, 4, `exit ${code} (expected 4), output:\n${out}`)
            assert.match(out, /vc\+\+-runtime-contract/, `the contract failure was not named:\n${out}`)
            assert.ok(!out.includes(RUNTIME_TITLE_ZH), `a missing-runtime verdict was invented:\n${out}`)
            assert.ok(!/PASS\s+vc\+\+-runtime/.test(out), `the preflight claimed a pass:\n${out}`)
        })

        t('a contract path that does not exist exits 4', () => {
            const { code, out } = runChecklist([
                '-Exe', missingExe, '-ExpectedSha', '0'.repeat(64), '-RuntimeDirs', empty,
                '-ContractScript', path.join(tmp, 'nope-contract.mjs'),
            ])
            assert.equal(code, 4, `exit ${code} (expected 4), output:\n${out}`)
            assert.match(out, /contract script not found/)
        })
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
}

// ------------------------------------------------------------ report

for (const [status, name] of r) console.log(`${status}  ${name}`)
for (const reason of skipped) console.log(`SKIPPED  ${reason}`)

const fails = r.filter(([status]) => status === 'FAIL').length
const skipNote = skipped.length > 0 ? `, ${skipped.length} skipped` : ''
console.log(`${r.length - fails}/${r.length} passed${skipNote}`)
if (skipped.length > 0) {
    console.log('NOTE: the behavioural half of this file needs PowerShell; on Windows CI/VM it runs for real.')
}
process.exit(fails ? 1 : 0)
