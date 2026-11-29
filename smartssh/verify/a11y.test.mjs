// contract: v59
// a11y.test.mjs — SmartSSH must be visible to Windows UIA / accessibility tooling.
//
// The defect this pins (measured on origin/smartssh, card t_aef94673): `git grep
// setAccessibilitySupportEnabled origin/smartssh` had ZERO hits. Chromium only builds a renderer's
// accessibility tree when a screen reader announces itself, which automated clients (winapp, uitree,
// pywinauto, winauto-mcp) never do — so those tools saw an empty shell window with no terminal, no
// proposal bar and no approve/reject buttons.
//
// Two halves, both checked here without ever launching the app:
//
//   1. MAIN PROCESS — `app.setAccessibilitySupportEnabled(true)` must exist, in a main-process file
//      (app/lib/index.ts), before the first window is created, and NOT in the renderer.
//   2. RENDERER MARKUP — the key controls must carry an identifiable accessible name:
//        * the `smartssh-bar` container gets an `aria-label`
//        * the approve button's `aria-label` contains 批准 or "Approve"
//        * the reject button's `aria-label` contains 拒絕 or "Reject"
//        * the terminal container exposes `role="textbox"` or an `aria-label`
//
// Every assertion is a pure function over source TEXT (exported), so the reverse mutants below can
// drive the very same code the real check uses. A mutant that deletes an `aria-label` must turn
// this suite red — otherwise the check would be decoration.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

const FILES = {
  mainEntry: 'app/lib/index.ts',
  rendererEntry: 'app/src/entry.ts',
  barComponent: 'tabby-terminal/src/components/smartsshBar.component.ts',
  terminalTemplate: 'tabby-terminal/src/components/baseTerminalTab.component.pug',
}

/** The Windows runner checks out CRLF; every assertion here is about tokens, not byte layout. */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const A11Y_CALL = 'app.setAccessibilitySupportEnabled(true)'

/* ============================================================ pure assertions (mutant-driveable) */

export function assertMainProcessEnablesA11y (mainEntry) {
  assert.match(mainEntry, /\bapp\.setAccessibilitySupportEnabled\(true\)/,
    'the main process must call app.setAccessibilitySupportEnabled(true)')
}

/** The renderer cannot toggle the accessibility tree; a call there would be a lie, not a fix. */
export function assertRendererDoesNotToggleA11y (rendererEntry) {
  assert.doesNotMatch(rendererEntry, /setAccessibilitySupportEnabled/,
    'the renderer must not call setAccessibilitySupportEnabled — it only works in the main process')
}

const SECTION = /<section\b[^>]*class="smartssh-bar"[^>]*>/
const APPROVE_BUTTON = /<button\b[^>]*\(click\)="approve\.emit\(\)"[^>]*>\s*批准/
const REJECT_BUTTON = /<button\b[^>]*\(click\)="reject\.emit\(\)"[^>]*>\s*略過/

function ariaLabel (tag) {
  const m = /aria-label="([^"]*)"/.exec(tag)
  return m ? m[1] : null
}

export function assertBarContainerLabel (component) {
  const section = SECTION.exec(component)
  assert.ok(section, 'the smartssh-bar <section> container is missing')
  const label = ariaLabel(section[0])
  assert.ok(label && label.trim(),
    'the smartssh-bar container must carry a non-empty aria-label so UIA can name it')
  assert.match(label, /proposal bar|SmartSSH/i,
    `smartssh-bar aria-label must name the bar, got ${JSON.stringify(label)}`)
}

export function assertApproveLabel (component) {
  const button = APPROVE_BUTTON.exec(component)
  assert.ok(button, 'the approve button ((click)="approve.emit()" …批准) is missing')
  const label = ariaLabel(button[0])
  assert.ok(label, 'the approve button must carry an aria-label')
  assert.match(label, /批准|Approve/i,
    `approve aria-label must contain 批准 or "Approve", got ${JSON.stringify(label)}`)
}

export function assertRejectLabel (component) {
  const button = REJECT_BUTTON.exec(component)
  assert.ok(button, 'the reject button ((click)="reject.emit()" …略過) is missing')
  const label = ariaLabel(button[0])
  assert.ok(label, 'the reject button must carry an aria-label')
  assert.match(label, /拒絕|Reject/i,
    `reject aria-label must contain 拒絕 or "Reject", got ${JSON.stringify(label)}`)
}

/** The terminal lives in `.content(#content, …)`; without a role/name UIA sees an anonymous box. */
export function assertTerminalContainerNamed (pug) {
  const line = /^\.content\(#content[^\n]*/m.exec(pug)
  assert.ok(line, 'the terminal .content(#content, …) container is missing')
  assert.match(line[0], /role=['"]textbox['"]|aria-label=['"][^'"]+['"]/,
    'the terminal container must expose role="textbox" or an aria-label so UIA can find it')
}

/* ================================================================================ main process */

const mainEntry = readRepo(FILES.mainEntry)
const rendererEntry = readRepo(FILES.rendererEntry)
const barComponent = readRepo(FILES.barComponent)
const terminalTemplate = readRepo(FILES.terminalTemplate)

test('main process forces the accessibility tree on, before the first window exists', () => {
  assertMainProcessEnablesA11y(mainEntry)

  const call = mainEntry.indexOf(A11Y_CALL)
  const ready = mainEntry.indexOf("app.on('ready'")
  const firstWindow = mainEntry.indexOf('const window = await application.newWindow(')
  assert.ok(ready >= 0, 'the app ready handler is missing')
  assert.ok(call > ready, 'setAccessibilitySupportEnabled must run inside the ready handler (after app is ready)')
  assert.ok(firstWindow >= 0, 'the first window creation line is missing')
  assert.ok(call < firstWindow,
    'setAccessibilitySupportEnabled must run before the first window is created, not after')

  // Electron's typings mark the API `@platform darwin,win32`; an unguarded call risks a startup
  // TypeError on Linux builds. Pin the platform guard so it cannot be "cleaned up" away.
  const guard = mainEntry.slice(Math.max(0, call - 300), call)
  assert.match(guard, /process\.platform\s*===\s*['"](win32|darwin)['"]/,
    'the call must stay behind a process.platform win32/darwin guard (Linux has no such API)')
})

test('the renderer does not try to toggle accessibility itself', () => {
  assertRendererDoesNotToggleA11y(rendererEntry)
})

/* ================================================================================== markup */

test('the smartssh-bar container carries an aria-label', () => {
  assert.doesNotThrow(() => assertBarContainerLabel(barComponent))
})

test('the approve button carries a 批准 / Approve aria-label', () => {
  assert.doesNotThrow(() => assertApproveLabel(barComponent))
})

test('the reject button carries a 拒絕 / Reject aria-label', () => {
  assert.doesNotThrow(() => assertRejectLabel(barComponent))
})

test('the terminal container exposes role=textbox or an aria-label', () => {
  assert.doesNotThrow(() => assertTerminalContainerNamed(terminalTemplate))
})

/* ========================================================================== reverse mutants */

test('mutant: deleting the approve aria-label turns the approve check red', () => {
  assert.doesNotThrow(() => assertApproveLabel(barComponent))
  const mutant = barComponent.replace(' aria-label="批准（Approve）"', '')
  assert.notEqual(mutant, barComponent, 'the mutant removal must actually change the source')
  assert.throws(() => assertApproveLabel(mutant), /aria-label/,
    'a build without the approve aria-label must fail here')
})

test('mutant: deleting the reject aria-label turns the reject check red', () => {
  assert.doesNotThrow(() => assertRejectLabel(barComponent))
  const mutant = barComponent.replace(' aria-label="略過（Skip · 拒絕）"', '')
  assert.notEqual(mutant, barComponent, 'the mutant removal must actually change the source')
  assert.throws(() => assertRejectLabel(mutant), /aria-label/,
    'a build without the reject aria-label must fail here')
})

test('mutant: deleting the bar container aria-label turns the container check red', () => {
  assert.doesNotThrow(() => assertBarContainerLabel(barComponent))
  const mutant = barComponent.replace('             aria-label="SmartSSH proposal bar"\n', '')
  assert.notEqual(mutant, barComponent, 'the mutant removal must actually change the source')
  assert.throws(() => assertBarContainerLabel(mutant), /aria-label/,
    'a build without the smartssh-bar aria-label must fail here')
})

test('mutant: stripping the terminal role/name turns the terminal check red', () => {
  assert.doesNotThrow(() => assertTerminalContainerNamed(terminalTemplate))
  const mutant = terminalTemplate.replace("role='textbox', aria-label='終端機 Terminal', ", '')
  assert.notEqual(mutant, terminalTemplate, 'the mutant removal must actually change the source')
  assert.throws(() => assertTerminalContainerNamed(mutant), /role="textbox" or an aria-label/,
    'a terminal container with no role/name must fail here')
})

test('mutant: removing the main-process call turns the enablement check red', () => {
  assert.doesNotThrow(() => assertMainProcessEnablesA11y(mainEntry))
  const mutant = mainEntry.split('\n').filter(line => !line.includes(A11Y_CALL)).join('\n')
  assert.ok(!mutant.includes(A11Y_CALL), 'the mutant removal must actually change the source')
  assert.throws(() => assertMainProcessEnablesA11y(mutant), /setAccessibilitySupportEnabled/,
    'a main process that never enables accessibility must fail here')
})

test('mutant: putting the call in the renderer is rejected', () => {
  assert.doesNotThrow(() => assertRendererDoesNotToggleA11y(rendererEntry))
  assert.throws(() => assertRendererDoesNotToggleA11y(`if (x) { ${A11Y_CALL} }`),
    /renderer must not call setAccessibilitySupportEnabled/,
    'the accessibility toggle belongs in the main process, not the renderer')
})
