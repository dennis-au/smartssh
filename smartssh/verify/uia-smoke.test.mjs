// uia-smoke.test.mjs — pins the Windows UIA smoke probe (smartssh/verify/uia-smoke.ps1).
//
// The probe's whole value is that it can only go GREEN on a real Windows session with a real
// accessibility tree. Everything below is the part Linux can honestly check: that the script still
// does the one thing that makes it a UIA probe (Add-Type UIAutomationClient + a Descendants walk +
// a named-control threshold reported through the exit code), that it emits the JSON shape the
// ci-status reader expects, and that it never gained an input-injection back door.
//
// The real execution is opt-in: set SMARTSSH_WINDOWS=1 on a Windows host that has the app running
// in the *same session*, otherwise this file prints `SKIP: needs VM 210 …` and exits 0. A skip is
// never reported as a PASS — the reason string is printed so a reader can see what did not run.
//
// Every assertion is a pure function over the script TEXT (exported), so the reverse mutants at the
// bottom drive the very same code the real check uses: deleting `UIAutomationClient` must go red.
//
// Run: node smartssh/verify/uia-smoke.test.mjs

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const PS1_REL = 'smartssh/verify/uia-smoke.ps1'
const PS1_PATH = join(REPO_ROOT, PS1_REL)

const SCRIPT = readFileSync(PS1_PATH, 'utf8').replace(/\r\n/g, '\n')

/* ============================================================ pure assertions (mutant-driveable) */

/**
 * The UIA client assembly: without this `Add-Type`, no AutomationElement type exists and the script
 * cannot read a tree at all. This is the token the card's mutant removes.
 */
export function assertUsesUiaClient (script) {
  assert.match(script, /Add-Type\s+-AssemblyName\s+UIAutomationClient/,
    'the probe must load the UIAutomationClient assembly (Add-Type -AssemblyName UIAutomationClient)')
}

/** A UI Automation read, not a window-title screenshot: a Descendants walk over TrueCondition. */
export function assertWalksDescendants (script) {
  assert.match(script, /\[System\.Windows\.Automation\.TreeScope\]::Descendants/,
    'the probe must enumerate with TreeScope.Descendants (that scope IS the recursion)')
  assert.match(script, /\[System\.Windows\.Automation\.Condition\]::TrueCondition/,
    'the probe must use TrueCondition so every descendant is considered')
  assert.match(script, /FindAll\s*\(/,
    'the probe must call FindAll on the window element')
}

/** The threshold is a parameter with the card-mandated default of 5. */
export function assertMinNamedParam (script) {
  assert.match(script, /\[int\]\$MinNamed\s*=\s*5\b/,
    '-MinNamed must be an [int] parameter defaulting to 5')
  assert.match(script, /uia-smoke\.ps1 -MinNamed 5/,
    'the usage block must show the -MinNamed 5 invocation the CI evidence is produced with')
}

/** Exit code carries the verdict: 0 = enough named controls, 2 = too few, 3 = no window/UIA. */
export function assertExitCodes (script) {
  assert.match(script, /if\s*\(\s*\$namedCount\s+-ge\s+\$MinNamed\s*\)\s*\{\s*exit 0/, 
    'the probe must exit 0 only when named >= MinNamed')
  assert.match(script, /exit 2/,
    'the probe must exit 2 when the named-control count is below MinNamed')
  assert.match(script, /exit 3/,
    'the probe must exit 3 when no window / no UIA attachment was possible')
}

/** The JSON contract the ci-status evidence file is read with. */
export function assertJsonShape (script) {
  assert.match(script, /window\s*=\s*\[ordered\]@\{/, 'the JSON must carry a `window` object')
  assert.match(script, /\bcontrols\s*=\s*@\(/, 'the JSON must carry a `controls` array')
  // Look inside the control-row construction itself: a `name`/`automationId` elsewhere in the file
  // (the window block) must not be able to satisfy a missing row field.
  const row = /\[void\]\$rows\.Add\(\[ordered\]@\{([\s\S]*?)\}\)/.exec(script)
  assert.ok(row, 'each control must be built as an [ordered]@{ … } row added to $rows')
  for (const key of ['name', 'controlType', 'automationId']) {
    assert.ok(new RegExp(`\\b${key}\\s*=`).test(row[1]),
      `each control row must carry a \`${key}\` field`)
  }
  assert.match(script, /ConvertTo-Json/, 'the probe must serialise its result with ConvertTo-Json')
  assert.match(script, /UTF8Encoding\(\$false\)/,
    'the JSON must be written UTF-8 without BOM (PowerShell Out-File would add one)')
}

/** Comment lines are prose; the read-only rule is about code. */
function codeOnly (script) {
  return script
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n')
}

/** A probe must not touch the UI. Any of these would make it a driver, not an observer. */
export function assertReadOnly (script) {
  const code = codeOnly(script)
  for (const banned of ['SendKeys', 'SendWait', 'InputSimulator', 'keybd_event', 'mouse_event']) {
    assert.ok(!code.includes(banned), `the probe must not inject input (found ${banned})`)
  }
  // .Invoke() on a UIA pattern clicks things; .SetValue/.SetFocus drive them. Read patterns only.
  assert.doesNotMatch(code, /\.Invoke\s*\(/, 'the probe must not invoke UIA patterns')
  assert.doesNotMatch(code, /\bSetValue\s*\(/, 'the probe must not SetValue on controls')
  assert.doesNotMatch(code, /\bSetFocus\s*\(/, 'the probe must not move focus')
}

/** Nothing may run the probe in a session that cannot see the window without saying so. */
export function assertSessionCaveat (script) {
  assert.match(script, /Session matters|SESSION MATTERS/i,
    'the header must warn that UIA is per-session (session 0 sees nothing of a session-1 window)')
  assert.match(script, /sessionId/, 'the JSON must record the session id it ran in')
}

function assertAll (script) {
  assertUsesUiaClient(script)
  assertWalksDescendants(script)
  assertMinNamedParam(script)
  assertExitCodes(script)
  assertJsonShape(script)
  assertReadOnly(script)
  assertSessionCaveat(script)
}

/* ============================================================ the structural suite */

test('the probe exists where the card says it does', () => {
  assert.ok(existsSync(PS1_PATH), `${PS1_REL} must exist`)
  assert.ok(SCRIPT.trim().length > 0, `${PS1_REL} must not be empty`)
})

test('the probe is a real UIA read with the card-mandated threshold and JSON shape', () => {
  assertAll(SCRIPT)
})

/* ============================================================ reverse mutants */
// Each mutant removes one thing the probe needs; the SAME assertion set must reject it.

const MUTANTS = [
  ['UIAutomationClient assembly removed', s => s.replace(/Add-Type -AssemblyName UIAutomationClient\r?\n/, ''), assertUsesUiaClient],
  ['Descendants scope replaced by Children', s => s.replace('TreeScope]::Descendants', 'TreeScope]::Children'), assertWalksDescendants],
  ['threshold default changed from 5', s => s.replace('[int]$MinNamed = 5', '[int]$MinNamed = 1'), assertMinNamedParam],
  ['-MinNamed parameter dropped from usage', s => s.replace('uia-smoke.ps1 -MinNamed 5', 'uia-smoke.ps1'), assertMinNamedParam],
  ['exit 0 no longer gated on the count', s => s.replace('if ($namedCount -ge $MinNamed) { exit 0 }', 'exit 0'), assertExitCodes],
  ['automationId dropped from the JSON rows', s => s.replace(/\s*automationId\s*=\s*if[^\n]*\n/, '\n'), assertJsonShape],
  ['BOM-free write replaced by Out-File', s => s.replace('(New-Object System.Text.UTF8Encoding($false))', "'utf8'"), assertJsonShape],
  ['input injection added (SendKeys)', s => s.replace('$ErrorActionPreference', 'Add-Type -AssemblyName System.Windows.Forms\n[System.Windows.Forms.SendKeys]::SendWait("x")\n$ErrorActionPreference'), assertReadOnly],
  ['UIA pattern invoke added', s => s.replace('$found = $root.FindAll(', '$root.GetCurrentPattern(0).Invoke()\n    $found = $root.FindAll('), assertReadOnly],
]

for (const [label, mutate, check] of MUTANTS) {
  test(`mutant goes red: ${label}`, () => {
    const mutated = mutate(SCRIPT)
    assert.notEqual(mutated, SCRIPT, `mutant did not change the script: ${label}`)
    assert.throws(() => check(mutated), undefined, `mutant must fail the check: ${label}`)
  })
}

/* ============================================================ real run (Windows only) */

const WINDOWS = process.env.SMARTSSH_WINDOWS === '1'
const MIN_NAMED = Number(process.env.SMARTSSH_MIN_NAMED) || 5

test('real UIA dump on Windows (opt-in)', { skip: WINDOWS ? false : 'needs VM 210 — set SMARTSSH_WINDOWS=1 inside the app\'s own session' }, () => {
  if (!WINDOWS) {
    // node:test prints the skip reason above; say the same thing on stdout for the CI log.
    console.log('SKIP: needs VM 210 — real UIA dump not run (SMARTSSH_WINDOWS != 1)')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'uia-smoke-'))
  const out = join(dir, 'uia-smoke.json')
  let stdout = ''
  let code = 0
  try {
    stdout = execFileSync('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1_PATH,
      '-MinNamed', String(MIN_NAMED), '-OutFile', out,
    ], { encoding: 'utf8', timeout: 180_000 })
  } catch (err) {
    stdout = `${err.stdout || ''}${err.stderr || ''}`
    code = err.status ?? -1
  }
  console.log(stdout.trim())
  assert.equal(code, 0, `uia-smoke.ps1 must exit 0 with named >= ${MIN_NAMED}\n${stdout}`)

  assert.ok(existsSync(out), `the probe must write its JSON to ${out}`)
  const raw = readFileSync(out)
  assert.notDeepEqual([...raw.slice(0, 3)], [0xef, 0xbb, 0xbf], 'the JSON must be BOM-free')
  const doc = JSON.parse(raw.toString('utf8'))

  assert.ok(doc.window, 'the JSON must name the window')
  assert.ok(Array.isArray(doc.controls), 'the JSON must carry a controls array')
  const named = doc.controls.filter(c => (c.name || '').trim().length > 0)
  assert.ok(named.length >= MIN_NAMED,
    `expected >= ${MIN_NAMED} named controls, got ${named.length} of ${doc.controls.length}`)
  for (const row of named) {
    assert.ok(typeof row.controlType === 'string' && row.controlType.length > 0,
      `named control ${JSON.stringify(row.name)} must carry a controlType`)
    assert.ok(typeof row.automationId === 'string', 'automationId must always be a string')
  }
  assert.equal(doc.counts.named, named.length, 'the recorded named count must match the rows')
})

// Keep the exported helpers from being tree-shaken out of the module graph in future refactors.
export const _mutantCount = MUTANTS.length
