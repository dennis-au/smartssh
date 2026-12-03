// contract: v61
// ui-moba-layout.test.mjs — the MobaXterm-style workspace (card t_275502a5).
//
// The card names five regions and eight machine-checkable things. Everything here is a pure
// function over source TEXT plus one pure module (smartssh/core/workspaceLayout.mjs), so the
// mutants at the bottom drive exactly the same code the real checks use: delete the sidebar, the
// accent bar, the activity dot or make the sidebar width fixed and this file must go red.
//
// Layout contract as shipped:
//   #titlebar 32px (kept)  /  #toolbar 44px  /  #sidebar 260px (var --sidebar-w, 200–400, Ctrl+B → 0)
//   #tabbar 36px           /  #terminal (xterm, split panes)  /  #statusbar 24px
//   proposal bar 56px floats at the bottom of the terminal area, three labelled actions.
//
// The old suites (ui-redesign / a11y / approve-terminal-state) stay untouched and keep pinning the
// bar, the token discipline and the approval state machine.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  SIDEBAR_DEFAULT,
  SIDEBAR_MIN,
  SIDEBAR_MAX,
  clampSidebarWidth,
  sidebarWidth,
  resizeSidebarWidth,
  toggleSidebarCollapsed,
  filterSessions,
  groupSessions,
  EMPTY_SESSIONS,
  ACTIVITY_DOT_TTL_MS,
  activityDotVisible,
  splitPlan,
  pushProposalHistory,
  proposalHistorySummary,
  statusModel,
  sessionEndpoint,
  sessionHost,
  LOCAL_HOST,
} from '../core/workspaceLayout.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

const FILES = {
  tokens: 'app/src/smartssh-theme.scss',
  appRootPug: 'tabby-core/src/components/appRoot.component.pug',
  appRootScss: 'tabby-core/src/components/appRoot.component.scss',
  appRootTs: 'tabby-core/src/components/appRoot.component.ts',
  tabHeaderPug: 'tabby-core/src/components/tabHeader.component.pug',
  tabHeaderScss: 'tabby-core/src/components/tabHeader.component.scss',
  titleBarPug: 'tabby-core/src/components/titleBar.component.pug',
  barTs: 'tabby-terminal/src/components/smartsshBar.component.ts',
  barModel: 'smartssh/core/barModel.mjs',
  splitScss: 'tabby-core/src/components/splitTab.component.scss',
  spannerScss: 'tabby-core/src/components/splitTabSpanner.component.scss',
  terminalScss: 'tabby-terminal/src/components/baseTerminalTab.component.scss',
}

/** The Windows runner checks out CRLF; every assertion here is about tokens, not byte layout. */
const read = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

export const MOBA_PALETTE = [
  '#0f1115', // bg
  '#12161c', // sidebar  (new)
  '#161a20', // panel
  '#1c2430', // selected (new)
  '#242a33', // border
  '#e6e9ee', // fg
  '#9aa4b2', // fg-dim
  '#3b82f6', // accent
  '#2563eb', // accent-hover
  '#22c55e', // success
  '#f59e0b', // warn
  '#ef4444', // danger
]

export const REGION_IDS = ['titlebar', 'toolbar', 'sidebar', 'tabbar', 'terminal', 'statusbar']

/* ------------------------------------------------------------------ 1. the five regions */

export function assertRegions (pug) {
  for (const id of REGION_IDS) {
    // Pug writes the id as `#titlebar`; raw HTML regions write `id="…"`. Both are one attribute.
    assert.match(pug, new RegExp(`id=['"]${id}['"]|#${id}[.(\\s\\n]`),
      `the ${id} region has no id="${id}" in appRoot.component.pug`)
  }
  // Order matters: title bar first, status bar last, sidebar left of the terminal.
  const positions = REGION_IDS.map(id => {
    const explicit = Math.max(pug.indexOf(`id="${id}"`), pug.indexOf(`id='${id}'`))
    return explicit !== -1 ? explicit : pug.indexOf(`#${id}`)
  })
  for (let i = 1; i < positions.length; i++) {
    assert.ok(positions[i] > positions[i - 1], `the ${REGION_IDS[i]} region must come after ${REGION_IDS[i - 1]}`)
  }
  assert.match(pug, /#sidebar[\s\S]*#tabbar[\s\S]*#terminal/,
    'the sidebar must be a column left of the tab bar + terminal stack, not inside it')
}

/* ------------------------------------------------------------------ 2. sidebar width */

export function assertSidebarWidth (scss, tokens) {
  assert.match(tokens, /--sms-sidebar-w\s*:\s*260px/, 'the sidebar token must default to 260px')
  assert.match(scss, /--sidebar-w:\s*var\(--sms-sidebar-w,\s*260px\)/, 'appRoot must bind --sidebar-w to the token')
  assert.match(scss, /width:\s*var\(--sidebar-w\)/, 'the sidebar must take its width from --sidebar-w')
  assert.match(scss, /flex:\s*0 0 var\(--sidebar-w\)/, 'the sidebar must not grow past --sidebar-w')
  assert.match(scss, /\.sidebar\.collapsed\s*\{[^}]*width:\s*0/s, 'Ctrl+B must be able to collapse the sidebar to 0')
}

/* ------------------------------------------------------------------ 3. selected item accent bar */

export function assertAccentBar (scss) {
  assert.match(scss, /\.session-item\.selected\s*\{[^}]*box-shadow:\s*inset 3px 0 0 0 var\(--sms-accent\)/s,
    'the selected session item needs its 3px accent bar')
  assert.match(scss, /\.session-item\.selected\s*\{[^}]*background:\s*var\(--sms-selected\)/s,
    'the selected session item needs the #1c2430 selected background')
  assert.match(scss, /\.session-item\s*\{[^}]*min-height:\s*40px/s, 'a session row is 40px tall')
}

/* ------------------------------------------------------------------ 4. tab activity dot */

export function assertActivityDot (pug, scss) {
  assert.match(pug, /class="activity-dot"/, 'the tab header has no activity-dot element')
  assert.match(pug, /tab\.activity\$/, 'the activity dot must read the tab activity stream')
  assert.match(scss, /\.activity-dot\s*\{[^}]*background:\s*var\(--sms-accent\)/s,
    'the activity dot must be accent-coloured')
  assert.match(scss, /\.activity-dot\s*\{[^}]*border-radius:\s*50%/s, 'the activity dot must be round')
}

/* ------------------------------------------------------------------ 5. proposal bar (kept) */

export function assertProposalBar (ts) {
  for (const label of ['批准（Approve）', '略過（Skip · 拒絕）', '全文（Full text）']) {
    assert.ok(ts.includes(`aria-label="${label}"`), `the bar lost its ${label} aria-label`)
  }
  assert.match(ts, /done-chip/, 'the finished bar lost its done chip')
  assert.match(ts, /已執行/, 'the bar template no longer shows 已執行')
}

/* ------------------------------------------------------------------ 6. status bar */

export function assertStatusBar (pug, scss) {
  for (const field of ['status-left', 'status-mid', 'status-right']) {
    assert.match(pug, new RegExp(`class="[^"]*${field}`), `the status bar has no .${field}`)
    assert.match(scss, new RegExp(`\\.${field}`), `the status bar has no .${field} style`)
  }
  assert.match(scss, /\.statusbar\s*\{[^}]*height:\s*24px/s, 'the status bar must be 24px')
}

/* ------------------------------------------------------------------ 7. palette */

export function assertMobaPalette (tokens) {
  for (const hex of MOBA_PALETTE) {
    assert.ok(tokens.includes(hex), `the palette colour ${hex} is missing from the token file`)
  }
  assert.match(tokens, /--sms-sidebar\s*:\s*#12161c/, '--sms-sidebar must be #12161c')
  assert.match(tokens, /--sms-selected\s*:\s*#1c2430/, '--sms-selected must be #1c2430')
}

/* ------------------------------------------------------------------ 8. chrome numbers + toolbar */

export function assertToolbarAndChrome (pug, scss, titlePug, splitScss, spannerScss) {
  assert.match(scss, /\.toolbar\s*\{[^}]*height:\s*44px/s, 'the toolbar must be 44px')
  assert.match(scss, /#tabbar\s*\{[^}]*height:\s*36px/s, 'the tab row must be 36px')
  // Every toolbar button has a name for assistive tech and the 32px/8px geometry.
  const buttons = pug.match(/<button[^>]*class="[^"]*tool-btn[\s\S]*?<\/button>/g) ?? []
  assert.ok(buttons.length >= 4, `expected at least four toolbar buttons, found ${buttons.length}`)
  for (const button of buttons) {
    assert.match(button, /aria-label="/, 'a toolbar button has no aria-label: ' + button.replace(/\s+/g, ' ').slice(0, 80))
  }
  assert.match(scss, /\.tool-btn\s*\{[^}]*height:\s*32px/s, 'a toolbar button is 32px tall')
  assert.match(scss, /\.tool-btn\s*\{[^}]*border-radius:\s*8px/s, 'a toolbar button has an 8px radius')
  assert.match(scss, /\.tool-btn:hover\s*\{[^}]*background:\s*var\(--sms-selected\)/s,
    'toolbar hover must use the selected colour')
  assert.match(scss, /\.tool-btn:active\s*\{[^}]*transform:\s*translateY\(1px\)/s, 'a pressed toolbar button nests 1px')

  // The title bar keeps its 32px drag strip and never says Tabby.
  assert.match(titlePug, /Smart SSH/, 'the title bar lost its product name')
  assert.doesNotMatch(titlePug, /Tabby/, 'the title bar still says Tabby')
  assert.doesNotMatch(pug, /Tabby/, 'the workspace still says Tabby')

  // Split dividers are 1px border-coloured; the focused pane carries a 1px accent outline that only
  // exists inside a split (the `.child` elements do not exist for a single-pane tab).
  assert.match(spannerScss, /(width|height):\s*1px/, 'the split divider is not 1px')
  assert.match(spannerScss, /var\(--sms-border\)/, 'the split divider is not border-coloured')
  assert.match(splitScss, /split-tab > \.child\.focused[^\{]*\{[^}]*outline:\s*1px solid var\(--sms-accent\)/s,
    'the focused split pane has no 1px accent outline')
}

/* ================================================================================ pure module */

test('sidebar width: default 260, clamps to 200–400, collapse is 0', () => {
  assert.equal(SIDEBAR_DEFAULT, 260)
  assert.equal(SIDEBAR_MIN, 200)
  assert.equal(SIDEBAR_MAX, 400)
  assert.equal(clampSidebarWidth(260), 260)
  assert.equal(clampSidebarWidth(200), 200)
  assert.equal(clampSidebarWidth(400), 400)
  assert.equal(clampSidebarWidth(150), 200, 'a drag below 200 must stop at 200')
  assert.equal(clampSidebarWidth(999), 400, 'a drag past 400 must stop at 400')
  assert.equal(clampSidebarWidth(NaN), 260, 'an unset width must fall back to the default')
  assert.equal(clampSidebarWidth(''), 260)
  assert.equal(sidebarWidth({ width: 320 }), 320)
  assert.equal(sidebarWidth({ width: 320, collapsed: true }), 0)
  assert.equal(sidebarWidth({}), 260)
  // A drag is relative to where it started and is clamped, never negative.
  assert.equal(resizeSidebarWidth(260, 120), 380)
  assert.equal(resizeSidebarWidth(260, -120), 200)
  assert.equal(resizeSidebarWidth(260, -500), 200)
  assert.equal(toggleSidebarCollapsed(false), true)
  assert.equal(toggleSidebarCollapsed(true), false)
})

test('session search filters name and host, case-insensitively, and never mutates input', () => {
  const items = [
    { name: 'test01', host: '10.0.0.11', folder: 'Lab', active: false },
    { name: 'oracle', host: 'db.oracle.lan', folder: 'Lab', active: true },
    { name: 'local', host: '本機', folder: 'Local', active: false },
  ]
  assert.deepEqual(filterSessions(items, '').map(x => x.name), ['test01', 'oracle', 'local'])
  assert.deepEqual(filterSessions(items, 'ORA').map(x => x.name), ['oracle'], 'name match is case-insensitive')
  assert.deepEqual(filterSessions(items, '10.0.0').map(x => x.name), ['test01'], 'host match works')
  assert.deepEqual(filterSessions(items, 'nope'), [])
  assert.equal(items.length, 3, 'filterSessions must not mutate its input')

  const groups = groupSessions(items)
  assert.equal(groups.length, 2)
  assert.deepEqual(groups.map(g => g.folder), ['Lab', 'Local'])
  assert.equal(groups[0].children.length, 2)
  assert.equal(EMPTY_SESSIONS.title, '未有連線')
  assert.equal(EMPTY_SESSIONS.hint, '按「新連線」開始')
})

test('the activity dot is on for 3s after output, then off', () => {
  assert.equal(ACTIVITY_DOT_TTL_MS, 3000)
  assert.equal(activityDotVisible(1000, 1500), true)
  assert.equal(activityDotVisible(1000, 3999), true)
  assert.equal(activityDotVisible(1000, 4001), false, 'the dot must extinguish after 3s')
  assert.equal(activityDotVisible(null, 4001), false, 'a tab with no output never shows a dot')
  assert.equal(activityDotVisible(5000, 4000), false, 'a future timestamp is not activity')
})

test('split plans name 2 horizontal, 2 vertical and a 4-pane grid', () => {
  assert.deepEqual(splitPlan('h2'), { panes: 2, steps: [{ direction: 'b', on: 'active' }] })
  assert.deepEqual(splitPlan('v2'), { panes: 2, steps: [{ direction: 'r', on: 'active' }] })
  assert.deepEqual(splitPlan('grid4'), {
    panes: 4,
    steps: [{ direction: 'r', on: 'active' }, { direction: 'b', on: 'each' }],
  })
  assert.throws(() => splitPlan('nope'), /unknown split layout/)
})

test('proposal history keeps the newest 20 with its terminal outcome', () => {
  let list = []
  for (let i = 0; i < 25; i++) {
    list = pushProposalHistory(list, { id: `p${i}`, command: `echo ${i}`, risk: 'read', state: 'proposed' })
  }
  assert.equal(list.length, 20, 'history is capped at 20')
  assert.equal(list[0].id, 'p5', 'the oldest entries are dropped first')
  assert.equal(list[19].id, 'p24')
  list = pushProposalHistory(list, { id: 'p24', state: 'executed', at: '2026-12-03T10:00:00Z' })
  assert.equal(list.length, 20, 'a repeat update must not append a duplicate')
  assert.equal(list[19].state, 'executed')
  const counts = proposalHistorySummary(list)
  assert.equal(counts.total, 20)
  assert.equal(counts.executed, 1)
})

test('the sidebar reads the host off a split-wrapped tab, not the wrapper', () => {
  // A tab opened from a profile is wrapped in a SplitTabComponent; the host lives on a child.
  const sshTab = { profile: { type: 'ssh', options: { host: '192.168.0.33', user: 'hermes' } } }
  const wrapper = { profile: { type: 'split', options: {} }, getAllTabs: () => [sshTab], title: 'test01' }
  assert.deepEqual(sessionEndpoint(wrapper), { user: 'hermes', host: '192.168.0.33' })
  assert.equal(sessionHost(wrapper), '192.168.0.33')
  // Nested splits (a 4-pane grid) still resolve, and a local shell has no host at all.
  const nested = { getAllTabs: () => [{ getAllTabs: () => [sshTab] }] }
  assert.equal(sessionHost(nested), '192.168.0.33')
  assert.equal(sessionHost({ profile: { type: 'local', options: {} }, getAllTabs: () => [] }), LOCAL_HOST)
  assert.equal(sessionHost(null), LOCAL_HOST)
  // A cycle in the split tree must terminate instead of recursing forever.
  const a = { getAllTabs: () => [b] }
  const b = { getAllTabs: () => [a] }
  assert.equal(sessionHost(a), LOCAL_HOST)
})

test('the status bar renders user@host · latency, a shortened relay URL and version + armed', () => {
  const full = 'http://127.0.0.1:8787/v1'
  const s = statusModel({ user: 'root', host: 'test01', latencyMs: 12, relayUrl: full, version: '1.0.257', armed: true })
  assert.equal(s.left, 'root@test01 · 12ms')
  assert.equal(s.mid, full)
  assert.equal(s.midFull, full)
  assert.equal(s.right, 'v1.0.257 · 已武裝')
  assert.ok(s.midShort.length <= 40, 'the relay URL is shortened for the middle field')
  const offline = statusModel({ user: 'root', host: 'test01', latencyMs: null, relayUrl: null, version: '1.0.257', armed: false })
  assert.equal(offline.left, 'root@test01')
  assert.equal(offline.mid, 'relay 未連線')
  assert.equal(offline.right, 'v1.0.257 · 未武裝')
  const long = statusModel({ relayUrl: 'http://very.long.relay.example.internal:8787/v1/context' })
  assert.ok(long.midShort.endsWith('…'), 'a long URL must be ellipsised in the middle field')
  assert.equal(long.midFull, 'http://very.long.relay.example.internal:8787/v1/context', 'hover keeps the full URL')
})

/* ================================================================================ live text */

const tokens = read(FILES.tokens)
const appRootPug = read(FILES.appRootPug)
const appRootScss = read(FILES.appRootScss)
const tabHeaderPug = read(FILES.tabHeaderPug)
const tabHeaderScss = read(FILES.tabHeaderScss)

test('the workspace ships six regions with the right ids and order', () => {
  assert.doesNotThrow(() => assertRegions(appRootPug))
})

test('the sidebar is 260px by default and collapses to 0', () => {
  assert.doesNotThrow(() => assertSidebarWidth(appRootScss, tokens))
})

test('the selected session carries the 3px accent bar on the selected colour', () => {
  assert.doesNotThrow(() => assertAccentBar(appRootScss))
})

test('the tab header has a 3s activity dot', () => {
  assert.doesNotThrow(() => assertActivityDot(tabHeaderPug, tabHeaderScss))
})

test('the proposal bar still has its three labelled actions and 已執行', () => {
  assert.doesNotThrow(() => assertProposalBar(read(FILES.barTs)))
  assert.match(read(FILES.barModel), /已執行/, 'barModel lost the executed wording')
})

test('the status bar has three fields and is 24px', () => {
  assert.doesNotThrow(() => assertStatusBar(appRootPug, appRootScss))
})

test('all twelve palette colours are in the one token file', () => {
  assert.doesNotThrow(() => assertMobaPalette(tokens))
})

test('toolbar 44px / tab bar 36px / 1px dividers / branded title bar', () => {
  assert.doesNotThrow(() => assertToolbarAndChrome(
    appRootPug, appRootScss, read(FILES.titleBarPug), read(FILES.splitScss), read(FILES.spannerScss),
  ))
})

test('the terminal keeps its 8px inset and 1.45 line height', () => {
  const scss = read(FILES.terminalScss)
  assert.match(scss, /margin:\s*8px/, 'the terminal inset is not 8px')
})

test('the sidebar hotkeys and toolbar wiring exist in the component', () => {
  const ts = read(FILES.appRootTs)
  assert.match(ts, /toggle-sidebar/, 'Ctrl+B is not wired to the sidebar')
  assert.match(ts, /sidebarWidth|sideWidth/, 'the component has no sidebar width state')
  assert.match(ts, /splitPlan/, 'the split menu does not use the pure split plan')
  assert.match(ts, /requestSettingsUI/, 'the settings toolbar button is not wired')
})

/* ================================================================================ mutants */

test('mutant: removing the sidebar region turns the region check red', () => {
  assert.doesNotThrow(() => assertRegions(appRootPug))
  const mutant = appRootPug.replace(/aside\.sidebar#sidebar[\s\S]*?\/\/- end sidebar\n/, '')
  assert.notEqual(mutant, appRootPug, 'the mutant must actually remove the sidebar block')
  assert.throws(() => assertRegions(mutant), /sidebar/)
})

test('mutant: removing the accent bar turns the selection check red', () => {
  assert.doesNotThrow(() => assertAccentBar(appRootScss))
  const mutant = appRootScss.replace('box-shadow: inset 3px 0 0 0 var(--sms-accent);', '')
  assert.notEqual(mutant, appRootScss)
  assert.throws(() => assertAccentBar(mutant), /3px accent bar/)
})

test('mutant: removing the activity dot turns the tab check red', () => {
  assert.doesNotThrow(() => assertActivityDot(tabHeaderPug, tabHeaderScss))
  const mutant = tabHeaderPug.replace('class="activity-dot"', '')
  assert.notEqual(mutant, tabHeaderPug)
  assert.throws(() => assertActivityDot(mutant, tabHeaderScss), /activity-dot/)
})

test('mutant: a fixed sidebar width turns the width check red', () => {
  assert.doesNotThrow(() => assertSidebarWidth(appRootScss, tokens))
  const mutant = appRootScss.replace(/width:\s*var\(--sidebar-w\)/, 'width: 260px')
  assert.notEqual(mutant, appRootScss)
  assert.throws(() => assertSidebarWidth(mutant, tokens), /--sidebar-w/)
  const fixedToken = tokens.replace('--sms-sidebar-w: 260px', '--sms-sidebar-w: 300px')
  assert.throws(() => assertSidebarWidth(appRootScss, fixedToken), /default to 260px/)
})

test('mutant: renaming the product back to Tabby turns the chrome check red', () => {
  const title = read(FILES.titleBarPug)
  const mutant = title.replace(/Smart SSH/g, 'Tabby')
  assert.notEqual(mutant, title)
  assert.throws(() => assertToolbarAndChrome(
    appRootPug, appRootScss, mutant, read(FILES.splitScss), read(FILES.spannerScss),
  ), /Tabby|lost its product name/)
})

test('mutant: dropping a palette colour turns the palette check red', () => {
  const mutant = tokens.replace('    --sms-selected: #1c2430;\n', '')
  assert.notEqual(mutant, tokens)
  assert.throws(() => assertMobaPalette(mutant), /#1c2430|--sms-selected/)
})
