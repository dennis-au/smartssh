// contract: v60
// titlebar-dblclick.test.mjs — UAT v1.0.256 B5: a double click on the title strip must maximise and
// restore the window, including when the strip is a `-webkit-app-region: drag` (the OS caption).
//
// The contract has three parts, because the bug had three:
//   1. the decision (pure): title bar / tab bar, never mid-drag, never on a window control;
//   2. the renderer binding: the title element really binds a dblclick that goes through (1);
//   3. the main-process hook: on Windows a drag region never delivers a dblclick to the renderer, so
//      WM_NCLBUTTONDBLCLK has to be answered where the OS sends it — and only when the window can
//      actually be maximised (SMARTSSH_MEASURE creates it with maximizable:false, which is why the
//      UAT saw 699x520 unchanged while the harness flag was on).
//
// Mutation: drop the main-process hook, or the pug binding, or the `dragging` guard, and this file
// goes red — each of those was checked by hand and the output is in the task handoff.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DBLCLICK_DEBOUNCE_MS, DBLCLICK_SURFACES, WM_NCLBUTTONDBLCLK, dblclickAction, isDragElement, takeDblclick,
} from '../core/titlebarDblclick.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(REPO, path), 'utf8')

test('a double click on the title strip maximises, and restores when already maximised', () => {
  assert.deepEqual([...DBLCLICK_SURFACES], ['titlebar', 'tabbar'])
  assert.equal(dblclickAction({ surface: 'titlebar' }), 'maximize')
  assert.equal(dblclickAction({ surface: 'titlebar', maximized: true }), 'restore')
  assert.equal(dblclickAction({ surface: 'tabbar' }), 'maximize')
})

test('a double click while dragging, on a control, or in a non-maximisable window does nothing', () => {
  assert.equal(dblclickAction({ surface: 'titlebar', dragging: true }), null,
    'a double click that ends a drag must not resize the window')
  assert.equal(dblclickAction({ surface: 'titlebar', onControl: true }), null,
    'the window buttons live inside the strip and must never maximise it')
  assert.equal(dblclickAction({ surface: 'titlebar', maximizable: false }), null,
    'a window created maximizable:false (measurement mode) has nothing to maximise to')
  assert.equal(dblclickAction({ surface: 'terminal' }), null, 'only the strips act')
  assert.equal(dblclickAction(), null)
})

test('the OS message constant is WM_NCLBUTTONDBLCLK and a duplicate delivery is ignored', () => {
  assert.equal(WM_NCLBUTTONDBLCLK, 0x00a3)
  assert.ok(DBLCLICK_DEBOUNCE_MS > 0 && DBLCLICK_DEBOUNCE_MS <= 500)
  const first = takeDblclick({ now: 1000 })
  assert.deepEqual([first.take, first.action], [true, 'toggle'])
  const duplicate = takeDblclick({ now: 1000 + DBLCLICK_DEBOUNCE_MS - 1, lastAt: first.lastAt })
  assert.equal(duplicate.take, false, 'the hook and the default handler must not double-toggle')
  const later = takeDblclick({ now: 1000 + DBLCLICK_DEBOUNCE_MS + 1, lastAt: first.lastAt })
  assert.equal(later.take, true, 'a real second double click still toggles')
})

test('the drag-region walk stops at a drag ancestor and at the top of the tree', () => {
  const make = (region, parent = null) => ({
    style: { webkitAppRegion: region ?? '' },
    getAttribute: () => null,
    parentElement: parent,
  })
  const strip = make('drag')
  const child = make('no-drag', strip)
  const loose = make('no-drag', make('no-drag'))
  assert.equal(isDragElement(child), true)
  assert.equal(isDragElement(loose), false)
  assert.equal(isDragElement(null), false)
})

test('the title element is a drag region and binds a dblclick that routes through the decision', () => {
  const pug = read('tabby-core/src/components/appRoot.component.pug')
  assert.match(pug, /title-bar\([\s\S]{0,400}\(dblclick\)=/, 'title-bar must bind dblclick')
  assert.match(pug, /\(dblclick\)='onTitleBarDblclick\(\$event\)'/, 'the binding must go through the guarded handler')
  const scss = read('tabby-core/src/components/titleBar.component.scss')
  assert.match(scss, /:host\s*\{[\s\S]{0,400}-webkit-app-region:\s*drag/,
    'the strip is the OS caption, which is why the renderer never sees the dblclick')
  assert.match(scss, /window-controls[\s\S]{0,200}-webkit-app-region:\s*no-drag/,
    'the window controls must not be part of the drag region')
})

test('the renderer handler uses the same decision and refuses to act mid-drag', () => {
  const ts = read('tabby-core/src/components/appRoot.component.ts')
  assert.match(ts, /import \{[^}]*dblclickAction[^}]*\} from '[^']*smartssh\/core\/titlebarDblclick\.mjs'/,
    'the component must import the one decision function')
  assert.match(ts, /onTitleBarDblclick\s*\(/, 'the guarded handler must exist')
  assert.match(ts, /dragging/, 'the handler must know whether a drag is in progress')
  assert.match(ts, /dblclickAction\(/, 'the handler must call the decision instead of maximising blindly')
})

// A specifier that reads correctly and resolves to nothing is the failure this test exists to stop:
// the first cut of the B5 fix wrote `../../smartssh/...` from tabby-core/src/components (which is
// tabby-core/smartssh), and this file passed while the Windows webpack gate failed with TS2307.
// Resolve every smartssh import from the file that writes it.
function smartsshImportSpecifiers (rel) {
  return [...read(rel).matchAll(/from\s+'([^']*\/smartssh\/[^']+)'/g)].map(m => m[1])
}

function unresolvedSmartsshImports (rel) {
  const dir = dirname(join(REPO, rel))
  return smartsshImportSpecifiers(rel).filter(spec => !existsSync(resolve(dir, spec)))
}

test('every smartssh import written by a renderer file resolves on disk', () => {
  const files = [
    'tabby-core/src/components/appRoot.component.ts',
    'tabby-terminal/src/api/baseTerminalTab.component.ts',
    'tabby-terminal/src/components/smartsshBar.component.ts',
    'app/lib/window.ts',
  ]
  for (const rel of files) {
    const specs = smartsshImportSpecifiers(rel)
    assert.ok(specs.length > 0, `${rel} should import the smartssh modules it uses`)
    assert.deepEqual(unresolvedSmartsshImports(rel), [],
      `${rel}: these import specifiers do not resolve to a file (relative depth is wrong)`)
  }
})

test('the main process answers WM_NCLBUTTONDBLCLK for a frameless, maximisable window', () => {
  const ts = read('app/lib/window.ts')
  assert.match(ts, /WM_NCLBUTTONDBLCLK/, 'the caption double click has to be answered in the main process')
  assert.match(ts, /hookWindowMessage\(WM_NCLBUTTONDBLCLK/,
    'Electron delivers the non-client message through hookWindowMessage(WM_NCLBUTTONDBLCLK)')
  assert.match(ts, /takeDblclick\(/, 'the duplicate delivery must go through the debounce gate')
  assert.match(ts, /process\.platform === 'win32'/, 'the hook is Windows-only')
  // Measurement mode is the honest reason the UAT window could not maximise; it must say so.
  assert.match(ts, /maximis\w*[^\n]*disabled|disabled[^\n]*maximis/i,
    'SMARTSSH_MEASURE creating a maximizable:false window must be logged, not silent')
})

// ---------------------------------------------------------------------------------------------
// B5 follow-up (t_9dfdf86f): the first fix armed a WM_NCLBUTTONDBLCLK hook that maximised the
// window from inside the message, and Chromium's own handler then toggled it back — the two
// cancelled out, so a posted caption double click left the window exactly where it was. A real
// OS double click on the drag strip is handled by Chromium without any WM_NCLBUTTONDBLCLK at all
// (proved on VM 210 with a bare Electron 43 window), so the hook may only ever be a *fallback*
// that acts after the native path has had its chance, and it must be armed again once the window
// is shown (an HWND rebuilt before the first show would leave the hook on a dead window).
import {
  CAPTION_FALLBACK_DELAY_MS, captionFallbackAction, createCaptionArmer, shouldArmCaptionHook,
} from '../core/titlebarCaption.mjs'

test('the caption hook is armed only for a frameless, maximisable Windows window', () => {
  assert.equal(shouldArmCaptionHook({ platform: 'win32', frame: false, maximizable: true }), true)
  assert.equal(shouldArmCaptionHook({ platform: 'win32', frame: false, maximizable: undefined }), true,
    'maximizable defaults to true, so an unspecified option must still arm')
  assert.equal(shouldArmCaptionHook({ platform: 'win32', frame: false, maximizable: false }), false,
    'SMARTSSH_MEASURE creates maximizable:false; nothing may be armed there')
  assert.equal(shouldArmCaptionHook({ platform: 'win32', frame: true, maximizable: true }), false,
    'a native frame already has Windows caption handling')
  assert.equal(shouldArmCaptionHook({ platform: 'darwin', frame: false, maximizable: true }), false)
  assert.equal(shouldArmCaptionHook({ platform: 'linux', frame: false, maximizable: true }), false)
})

test('the hook never toggles a window the OS or Chromium already toggled', () => {
  // The self-cancelling case that shipped: the hook maximised, the native handler restored.
  assert.equal(captionFallbackAction({ beforeMaximized: false, afterMaximized: true }), null,
    'something else already maximised it — acting again would cancel that out')
  assert.equal(captionFallbackAction({ beforeMaximized: true, afterMaximized: false }), null,
    'something else already restored it')
  // Nothing happened: the window cannot be maximised natively, so the fallback does the work.
  assert.equal(captionFallbackAction({ beforeMaximized: false, afterMaximized: false }), 'maximize')
  assert.equal(captionFallbackAction({ beforeMaximized: true, afterMaximized: true }), 'restore')
  assert.equal(captionFallbackAction({ beforeMaximized: false, afterMaximized: false, maximizable: false }), null,
    'a window that cannot maximise must not be toggled by the fallback either')
  assert.ok(CAPTION_FALLBACK_DELAY_MS >= 50 && CAPTION_FALLBACK_DELAY_MS <= 500,
    'the fallback has to run after the message is dispatched, but inside a human double click')
})

test('arming twice installs one hook, and a failed install can be retried', () => {
  const armer = createCaptionArmer()
  let installs = 0
  assert.deepEqual(armer.arm(() => installs++), { armed: true, installed: true })
  assert.deepEqual(armer.arm(() => installs++), { armed: true, installed: false },
    'a second arm must not install a second handler: two handlers would toggle twice')
  assert.equal(installs, 1)
  assert.equal(armer.armed, true)

  const flaky = createCaptionArmer()
  assert.throws(() => flaky.arm(() => { throw new Error('no hwnd yet') }))
  assert.equal(flaky.armed, false, 'a hook that never installed is not armed')
  let retried = 0
  assert.deepEqual(flaky.arm(() => retried++), { armed: true, installed: true })
  assert.equal(retried, 1)
})

test('window.ts arms the hook again on show/ready-to-show and defers the decision', () => {
  const ts = read('app/lib/window.ts')
  assert.match(ts, /from '\.\.\/\.\.\/smartssh\/core\/titlebarCaption\.mjs'/,
    'the arming rules must come from the tested module')
  assert.match(ts, /armCaptionHook\s*=\s*\(\)/, 'the arm step must be a named function so it can be re-run')
  assert.match(ts, /\.on\('show',\s*(this\.)?armCaptionHook\)/, 'an HWND rebuilt before the first show must be re-armed')
  assert.match(ts, /\.on\('ready-to-show',\s*(this\.)?armCaptionHook\)/)
  assert.match(ts, /shouldArmCaptionHook\(/, 'the arm decision must go through the module, not an inline if')

  // The callback must not toggle synchronously: that is exactly what cancelled the native action.
  const at = ts.indexOf('hookWindowMessage(WM_NCLBUTTONDBLCLK')
  assert.ok(at > 0, 'the hook has to be installed through hookWindowMessage(WM_NCLBUTTONDBLCLK)')
  const callback = ts.slice(at, at + 700)
  assert.match(callback, /applyCaptionFallback/, 'the callback must defer to the fallback decision')
  assert.doesNotMatch(callback, /\.(maximize|unmaximize)\(\)/,
    'no toggle inside the message callback: the OS/Chromium may be doing the same thing')
  assert.match(ts, /captionFallbackAction\(/, 'the deferred decision must be the tested pure function')
})
