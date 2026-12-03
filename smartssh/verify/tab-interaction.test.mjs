// tab-interaction.test.mjs — the interaction layer of the MobaXterm-style workbench (card t_32adb8a2).
//
// What is checked here and why it is not already covered:
//   * the contract test (ui-moba-layout.test.mjs) proves the DOM/tokens exist; this file proves the
//     BEHAVIOUR behind them actually does what the card says — a dot that expires after 3s, a drag
//     that resizes exactly two panes, a 4-pane grid that is really 2×2, a menu that cannot close the
//     tab it was opened on, an approve that cannot run twice, and Esc that skips exactly once;
//   * the wiring half reads the real component sources, so "the timer exists in a module but the
//     component never uses it" fails here.
//
// No Electron, no DOM: every decision lives in smartssh/core/*.mjs or is a static source check.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  ACTIVITY_DOT_TTL_MS,
  SPLIT_MIN_RATIO,
  TAB_MENU_LABELS,
  WORKBENCH_SHORTCUTS,
  WORKBENCH_SHORTCUTS_MACOS,
  activityDotVisible,
  resizeSplitRatios,
  splitPlan,
  tabCloseTargets,
} from '../core/workspaceLayout.mjs'
import { barModel, transition } from '../core/barModel.mjs'
import { ESCAPE_KEY, createEscapeSkip, escapeAction } from '../core/escapeSkip.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const FILES = {
  appRootPug: 'tabby-core/src/components/appRoot.component.pug',
  appRootScss: 'tabby-core/src/components/appRoot.component.scss',
  appRootTs: 'tabby-core/src/components/appRoot.component.ts',
  tabHeaderPug: 'tabby-core/src/components/tabHeader.component.pug',
  tabHeaderScss: 'tabby-core/src/components/tabHeader.component.scss',
  tabHeaderTs: 'tabby-core/src/components/tabHeader.component.ts',
  splitScss: 'tabby-core/src/components/splitTab.component.scss',
  spannerScss: 'tabby-core/src/components/splitTabSpanner.component.scss',
  barTs: 'tabby-terminal/src/components/smartsshBar.component.ts',
  terminalPug: 'tabby-terminal/src/components/baseTerminalTab.component.pug',
  hotkeys: 'tabby-core/src/hotkeys.ts',
  settingsConfig: 'tabby-settings/src/config.ts',
  winDefaults: 'tabby-core/src/configDefaults.windows.yaml',
  linuxDefaults: 'tabby-core/src/configDefaults.linux.yaml',
  macDefaults: 'tabby-core/src/configDefaults.macos.yaml',
}

/* ---------------------------------------------------------------- D. activity dot */

test('the activity dot lives 3s: lit on output, dark at 3001ms, never lit without output', () => {
  assert.equal(ACTIVITY_DOT_TTL_MS, 3000, 'the dot lifetime is 3s')
  const at = 1_000_000
  assert.equal(activityDotVisible(at, at), true, 'output just arrived -> dot is lit')
  assert.equal(activityDotVisible(at, at + 2999), true, 'still lit one millisecond before 3s')
  assert.equal(activityDotVisible(at, at + 3000), true, 'the 3s boundary is still within the ttl')
  assert.equal(activityDotVisible(at, at + 3001), false, 'the dot must expire after 3s')
  assert.equal(activityDotVisible(null, at), false, 'a tab that produced no output has no dot')
  assert.equal(activityDotVisible(at, at - 5), false, 'a clock that went backwards cannot keep a dot lit')
})

test('the tab header really drives the dot from output, with the 3s timer', () => {
  const pug = read(FILES.tabHeaderPug)
  const scss = read(FILES.tabHeaderScss)
  const ts = read(FILES.tabHeaderTs)
  assert.match(pug, /class="activity-dot"/, 'tabHeader.component.pug has no .activity-dot element')
  assert.match(scss, /\.activity-dot\s*\{[^}]*background:\s*var\(--sms-accent\)/s,
    '.activity-dot must be accent-coloured')
  assert.match(ts, /ACTIVITY_DOT_TTL_MS/, 'the component must use the shared 3s constant')
  assert.match(ts, /setTimeout\(/, 'the component must schedule the dot going out')
  assert.match(ts, /binaryOutput\$|activity\$/, 'the dot must be lit by output, not by a timer alone')
})

/* ---------------------------------------------------------------- E. split layouts */

test('the three split layouts are data: 2 橫, 2 直 and a real 2×2 grid', () => {
  const h2 = splitPlan('h2')
  assert.equal(h2.panes, 2, '2 橫 is two panes')
  assert.equal(h2.steps.length, 1)
  assert.equal(h2.steps[0].direction, 'b', '2 橫 separates the panes with a horizontal divider (stacked)')

  const v2 = splitPlan('v2')
  assert.equal(v2.panes, 2, '2 直 is two panes')
  assert.equal(v2.steps[0].direction, 'r', '2 直 puts the panes side by side')

  const grid4 = splitPlan('grid4')
  assert.equal(grid4.panes, 4, '4 格 is four panes')
  assert.deepEqual(grid4.steps, [
    { direction: 'r', on: 'active' },
    { direction: 'b', on: 'each' },
  ], '4 格 is split right, then split each column down -> 2×2')

  assert.throws(() => splitPlan('grid9'), /unknown split layout/, 'an unknown layout cannot be invented')
  // The plan is a copy: a caller mutating it cannot corrupt the next split.
  const again = splitPlan('h2')
  again.steps[0].direction = 'r'
  assert.equal(splitPlan('h2').steps[0].direction, 'b', 'splitPlan() must hand out copies')
})

test('dragging a divider resizes exactly the two panes it separates', () => {
  assert.deepEqual(resizeSplitRatios([0.5, 0.5], 1, 0.25), [0.75, 0.25], 'drag right -> the left pane grows')
  assert.deepEqual(resizeSplitRatios([0.5, 0.5], 1, -0.25), [0.25, 0.75], 'drag left -> the left pane shrinks')

  const three = resizeSplitRatios([0.3, 0.4, 0.3], 2, 0.1)
  assert.deepEqual(three.map(n => Math.round(n * 1e6) / 1e6), [0.3, 0.5, 0.2],
    'only the panes next to the divider move')
  assert.equal(Math.round(three.reduce((a, b) => a + b, 0) * 1e6) / 1e6, 1, 'the row still fills the container')

  const floor = n => Math.round(n * 1e6) / 1e6
  assert.deepEqual(resizeSplitRatios([0.5, 0.5], 1, -5).map(floor), [SPLIT_MIN_RATIO, 1 - SPLIT_MIN_RATIO],
    'a huge drag cannot collapse a pane below the floor')
  assert.deepEqual(resizeSplitRatios([0.5, 0.5], 1, 5).map(floor), [1 - SPLIT_MIN_RATIO, SPLIT_MIN_RATIO],
    'and it cannot grow one past the other pane\'s floor')
  assert.deepEqual(resizeSplitRatios([1], 1, 0.2), [1], 'a single pane has no divider to drag')
  assert.deepEqual(resizeSplitRatios([0.5, 0.5], 0, 0.2), [0.5, 0.5], 'divider index 0 does not exist')
})

test('the divider is 1px of --sms-border inside a 10px grab area, and the focus frame is split-only', () => {
  const spanner = read(FILES.spannerScss)
  assert.match(spanner, /height:\s*10px/, 'the grab area must stay 10px')
  assert.match(spanner, /height:\s*1px[\s\S]*?background:\s*var\(--sms-border\)/,
    'the visible divider must be 1px of --sms-border')
  assert.match(spanner, /width:\s*1px[\s\S]*?background:\s*var\(--sms-border\)/,
    'the vertical divider must be 1px of --sms-border too')

  const split = read(FILES.splitScss)
  assert.match(split, /split-tab > \.child\.focused\.multi-pane\s*\{[^}]*outline:\s*1px solid var\(--sms-accent\)/s,
    'the focused pane needs a 1px accent outline guarded by .multi-pane')
})

test('the pane wiring marks multi-pane and the terminal region', () => {
  assert.match(read(FILES.tabHeaderPug ? FILES.appRootPug : FILES.appRootPug), /\.content#terminal/,
    'the terminal region has no #terminal hook')
  assert.match(read(FILES.appRootTs), /activeTabIsSplit/, 'nothing computes "is this tab split"')
  assert.match(read('tabby-core/src/components/splitTab.component.ts'), /multi-pane/,
    'splitTab must mark panes .multi-pane so a single-pane tab is not outlined')
})

/* ---------------------------------------------------------------- D. tab bar */

test('the tab bar has the 36px region, the ＋ control and the three menu actions', () => {
  const pug = read(FILES.appRootPug)
  const scss = read(FILES.appRootScss)
  assert.match(pug, /\.tab-bar#tabbar/, 'the tab-bar region has no #tabbar hook')
  assert.match(pug, /button\.tab-new\([\s\S]*?aria-label='新分頁/, 'the ＋ new-tab control is missing or unlabelled')
  assert.match(scss, /(?:^|[\s,>])#tabbar\s*\{[^}]*height:\s*var\(--sms-tabbar-height\)/s,
    '#tabbar must take its height from --sms-tabbar-height')
  assert.equal(TAB_MENU_LABELS.others, '關閉其他')
  assert.equal(TAB_MENU_LABELS.all, '關閉全部')
  assert.equal(TAB_MENU_LABELS.split, '分割此 tab')
  assert.match(read(FILES.tabHeaderTs), /TAB_MENU_LABELS/, 'the tab context menu does not use the shared labels')
})

test('關閉其他 never includes the tab the menu was opened on', () => {
  const a = { id: 'a' }
  const b = { id: 'b' }
  const c = { id: 'c' }
  assert.deepEqual(tabCloseTargets([a, b, c], 'others', b), [a, c], 'others = everyone but the current tab')
  assert.deepEqual(tabCloseTargets([a, b, c], 'all', b), [a, b, c], 'all = every tab')
  assert.deepEqual(tabCloseTargets([a, b, c], 'split', b), [], 'split closes nothing')
  const list = [a, b]
  const targets = tabCloseTargets(list, 'all', a)
  list.pop()
  assert.equal(targets.length, 2, 'the target list is a copy: it survives app.tabs shrinking under it')
})

/* ---------------------------------------------------------------- F. proposal bar */

test('the proposal bar is #proposal-bar, only mounts while a proposal is pending, and keeps three actions', () => {
  const ts = read(FILES.barTs)
  const pug = read(FILES.terminalPug)
  assert.match(ts, /<section class="smartssh-bar"\s+id="proposal-bar"/,
    'the bar section is missing id="proposal-bar"')
  assert.match(pug, /smartssh-bar\(\*ngIf='smartsshProposal'/, 'the bar must only render while a proposal is pending')
  for (const label of ['批准', '略過', '全文']) {
    assert.match(ts, new RegExp(`aria-label="[^"]*${label}[^"]*"`), `the ${label} control lost its aria-label`)
  }
  assert.match(ts, /<button[^>]*\*ngIf="has\('approve'\)"/, 'the approve control must be model-gated')
  assert.match(ts, /已執行|\{\{ statusLine \}\}/, 'the finished bar must render its outcome chip')
})

test('approve runs once: the state machine refuses a second approve and the finished bar offers none', () => {
  assert.equal(transition('proposed', 'approve'), 'executing', 'the first approve moves to executing')
  assert.throws(() => transition('executing', 'approve'), /not available in state executing/,
    'a double approve must be impossible in the state machine')

  const live = barModel({ state: 'proposed', risk: 'read', autoRun: 'off' })
  assert.equal(live.canApprove, true, 'a pending proposal can be approved')
  assert.ok(live.controls.includes('approve'))

  const done = barModel({ state: 'exited', terminal: 'executed', risk: 'read', autoRun: 'off', exitCode: 0 })
  assert.equal(done.canApprove, false, 'a finished proposal cannot be approved')
  assert.ok(!done.controls.includes('approve'), 'a finished proposal lists no approve control')
  assert.throws(() => barModel({ state: 'proposed', terminal: 'executed', risk: 'read', autoRun: 'off' }),
    /requires a finished state|must not offer approve/, 'a model claiming a terminal outcome cannot keep approve')
})

test('Esc skips a pending proposal exactly once and is handed back to the terminal otherwise', () => {
  assert.equal(escapeAction({ model: { state: 'proposed', controls: ['approve', 'reject'] } }), 'reject')
  assert.equal(escapeAction({ model: { state: 'proposed', controls: ['approve'] } }), null,
    'no 略過 control -> Esc belongs to the terminal')
  assert.equal(escapeAction({ model: null }), null)

  let rejects = 0
  const model = { state: 'proposed', controls: ['approve', 'reject'], proposalId: 'p1' }
  const skip = createEscapeSkip({ getModel: () => model, reject: () => { rejects++ } })
  const event = { key: ESCAPE_KEY }
  assert.equal(skip.handle(event), true, 'the first Esc is consumed')
  assert.equal(skip.handle({ key: ESCAPE_KEY }), false, 'a repeated Esc for the same proposal is swallowed')
  assert.equal(rejects, 1, 'the proposal was skipped exactly once')
})

/* ---------------------------------------------------------------- shortcuts */

test('the shortcut table is bound for real on Windows, Linux and macOS', () => {
  assert.deepEqual(WORKBENCH_SHORTCUTS['new-tab'], ['Ctrl-Shift-T'])
  assert.deepEqual(WORKBENCH_SHORTCUTS['close-tab'], ['Ctrl-Shift-W'])
  assert.deepEqual(WORKBENCH_SHORTCUTS['split-tab'], ['Ctrl-Shift-D'])
  assert.deepEqual(WORKBENCH_SHORTCUTS['settings'], ['Ctrl-,'])
  assert.deepEqual(WORKBENCH_SHORTCUTS['skip-proposal'], ['Esc'])

  for (const file of [FILES.winDefaults, FILES.linuxDefaults]) {
    const yaml = read(file)
    assert.match(yaml, /^ {2}new-tab:\n {4}- 'Ctrl-Shift-T'$/m, `${file}: new-tab is not Ctrl+Shift+T`)
    assert.match(yaml, /^ {2}split-tab:\n {4}- 'Ctrl-Shift-D'$/m, `${file}: split-tab is not Ctrl+Shift+D`)
    assert.match(yaml, /^ {2}close-tab:\n {4}- 'Ctrl-Shift-W'$/m, `${file}: close-tab is not Ctrl+Shift+W`)
  }
  const mac = read(FILES.macDefaults)
  assert.match(mac, /^ {2}new-tab:\n {4}- '⌘-T'$/m, 'macOS: new-tab is not ⌘T')
  assert.match(mac, /^ {2}split-tab:\n {4}- '⌘-Shift-D'$/m, 'macOS: split-tab is not ⌘⇧D')
  assert.deepEqual(WORKBENCH_SHORTCUTS_MACOS['close-tab'], ['⌘-W'])

  // Ctrl+, is the Settings plugin's binding; it must stay exactly that.
  assert.match(read(FILES.settingsConfig), /settings:\s*\['Ctrl-,'\]/, 'Ctrl+, no longer opens Settings')
})

test('the components handle the workbench keys (and do not rebind Ctrl+B)', () => {
  const ts = read(FILES.appRootTs)
  assert.match(ts, /hotkey === 'new-tab'/, 'Ctrl+Shift+T is not handled')
  assert.match(ts, /hotkey === 'split-tab'/, 'Ctrl+Shift+D is not handled')
  assert.match(ts, /hotkey === 'close-tab'/, 'Ctrl+Shift+W is not handled')
  assert.match(read(FILES.hotkeys), /id: 'new-tab'/, 'new-tab is not a registered hotkey')
  assert.match(read(FILES.hotkeys), /id: 'split-tab'/, 'split-tab is not a registered hotkey')
  // The sidebar card owns Ctrl+B: the merged tree may handle 'toggle-sidebar', but this card must
  // not bind the key itself, so only the literal binding is forbidden here.
  assert.doesNotMatch(ts, /'Ctrl-Shift-B'/, 'Ctrl+B is bound in the component instead of configDefaults')
})

test('the terminal keeps its 14px Cascadia Mono / 1.45 / 8px inset contract', () => {
  // Non-regression: this card must not have moved the terminal's typography or padding.
  assert.match(read('tabby-terminal/src/components/baseTerminalTab.component.scss'), /margin:\s*8px/,
    'the terminal inset is no longer 8px')
  assert.match(read('tabby-terminal/src/config.ts'), /lineHeight:\s*1\.45/,
    'the terminal line height is no longer 1.45')
  assert.match(read('tabby-terminal/src/config.ts'), /fontSize:\s*14/, 'the terminal font size is no longer 14')
  assert.match(read('tabby-terminal/src/config.ts'), /font:\s*'Cascadia Mono, Consolas'/,
    'the terminal font is no longer Cascadia Mono, Consolas')
})
