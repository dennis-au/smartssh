// contract: v1 — independent tester contract for card t_275502a5 (MobaXterm-style workbench).
//
// SCOPE. Machine-checkable half of the layout spec, written from the card text BEFORE the layout
// exists in this branch, and deliberately independent of the implementer's own suite:
//   1. the six regions exist as stable hooks in `appRoot.component.pug`;
//   2. region heights: title 32 / toolbar 44 / tab bar 36 / status bar 24 / bar 56 / sidebar 260;
//   3. the sidebar takes its width from `--sidebar-w` and never from a fixed px value; the pure
//      clamp module keeps 200–400 and collapses to 0 (behavioural, not grep);
//   4. the selected session row carries the 3px `#3b82f6` accent rule on `#1c2430`;
//   5. the tab header has an `activity-dot` with a 3 s lifetime;
//   6. the proposal bar is `#proposal-bar`, 56px, carries three labelled actions, and a finished
//      proposal shows `已執行` with no pressable 批准 (behavioural through barModel/statusLine);
//   7. the status bar has lefts/middle/right with `user@host · latency`, the relay URL (truncated,
//      full on hover) and `vX · 已武裝` (behavioural through statusModel);
//   8. all twelve palette values are spelled once in the token file; no `Tabby` in UI text.
//
// Every assertion is a pure function over source TEXT or over a pure module, and every mutant test
// first asserts the REAL source passes and then that a single targeted deletion/rewrite fails. That
// order matters: a mutant test that only asserts `throws` would pass on a red baseline and prove
// nothing.
//
// NOT covered here (and why): no Electron render, no computed styles, no pixel diff, no real mouse
// drag — those need the VM 210 screenshot run (ci-status/ui-moba-<sha8>.json). UI suites that own
// adjacent rules are untouched and keep pinning them: ui-redesign.test.mjs (palette discipline,
// 56px bar chrome, 28px tab-header height), a11y.test.mjs (bar aria-label, terminal role),
// approve-terminal-state.test.mjs (approval state machine).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

const FILES = {
  tokens: 'app/src/smartssh-theme.scss',
  appRootPug: 'tabby-core/src/components/appRoot.component.pug',
  appRootScss: 'tabby-core/src/components/appRoot.component.scss',
  appRootTs: 'tabby-core/src/components/appRoot.component.ts',
  titleBarPug: 'tabby-core/src/components/titleBar.component.pug',
  titleBarScss: 'tabby-core/src/components/titleBar.component.scss',
  titleBarTs: 'tabby-core/src/components/titleBar.component.ts',
  tabHeaderPug: 'tabby-core/src/components/tabHeader.component.pug',
  tabHeaderScss: 'tabby-core/src/components/tabHeader.component.scss',
  tabHeaderTs: 'tabby-core/src/components/tabHeader.component.ts',
  barTs: 'tabby-terminal/src/components/smartsshBar.component.ts',
  barScss: 'tabby-terminal/src/components/smartsshBar.component.scss',
}

/** The Windows runner checks out CRLF; every assertion here is about tokens, not byte layout. */
const read = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

/**
 * Two modules carry the behaviour this file can execute without Electron. They are imported
 * dynamically so a missing module fails the tests that need it — with a sentence an implementer can
 * act on — instead of aborting the whole file at link time.
 */
async function tryImport (rel) {
  try {
    return await import(rel)
  } catch {
    return null
  }
}
const layout = await tryImport('../core/workspaceLayout.mjs')
const bar = await tryImport('../core/barModel.mjs')

/* ------------------------------------------------------------------ text helpers */

const HEX = /#[0-9a-fA-F]{3,8}\b/g

function escapeRe (s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Slice out `selector { … }` with brace matching, so a nested rule cannot end the block early. */
function cssBlock (text, selector) {
  const re = new RegExp(`(?:^|[\\s,>])${escapeRe(selector)}\\s*\\{`, 'm')
  const m = re.exec(text)
  if (!m) return null
  let depth = 0
  for (let i = text.indexOf('{', m.index); i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return text.slice(m.index, i + 1)
    }
  }
  return null
}

/**
 * Declarations written directly inside a block, with nested rules dropped. Without this, a nested
 * `width: 10px` (the folder caret) reads as "the sidebar hard-codes its width".
 */
function blockTopLevel (block) {
  let depth = 0
  let out = ''
  for (let i = block.indexOf('{'); i >= 0 && i < block.length; i++) {
    const ch = block[i]
    if (ch === '{') {
      depth++
      if (depth > 1) out += '\n'
      continue
    }
    if (ch === '}') {
      depth--
      if (depth === 0) break
      continue
    }
    if (depth === 1) out += ch
  }
  return out
}

/** Dark is the default block; the light `@media` override follows it. */
function darkBlock (text) {
  const at = text.indexOf('prefers-color-scheme: light')
  return at === -1 ? text : text.slice(0, at)
}

/** Drop every line that mentions `needle` — how a region/dot "disappears" in a mutant. */
function withoutLines (text, needle) {
  const lines = text.split('\n')
  const kept = lines.filter(l => !l.includes(needle))
  return { text: kept.join('\n'), removed: lines.length - kept.length }
}

/* ------------------------------------------------------------------ 1. regions */

/** Card order, top to bottom; `#sidebar` is a column left of the tab bar + terminal stack. */
export const REGIONS = ['titlebar', 'toolbar', 'sidebar', 'tabbar', 'terminal', 'statusbar']

function regionIndex (pug, id) {
  // Pug writes `#sidebar` / `aside.sidebar#sidebar(`, raw HTML writes `id="sidebar"`. Either hook.
  const re = new RegExp(`(?:id=['"]${id}['"]|#${id}(?![\\w-]))`)
  const m = re.exec(pug)
  return m ? m.index : -1
}

export function assertRegions (pug) {
  for (const id of REGIONS) {
    assert.notEqual(regionIndex(pug, id), -1,
      `the ${id} region has no stable hook (id="${id}" or #${id}) in ${FILES.appRootPug}`)
  }
  for (let i = 1; i < REGIONS.length; i++) {
    const prev = regionIndex(pug, REGIONS[i - 1])
    const cur = regionIndex(pug, REGIONS[i])
    assert.ok(cur > prev, `the ${REGIONS[i]} region must come after ${REGIONS[i - 1]} in the document`)
  }
  // The sidebar is a sibling column, not a wrapper around the terminal.
  const sidebar = regionIndex(pug, 'sidebar')
  const tabbar = regionIndex(pug, 'tabbar')
  assert.equal(regionIndex(pug.slice(sidebar, tabbar), 'terminal'), -1,
    'the terminal region is nested inside the sidebar column; it must sit right of it')
}

/* ------------------------------------------------------------------ 2. heights */

export function assertHeightTokens (tokens) {
  const dark = darkBlock(tokens)
  for (const [name, px] of [['titlebar', 32], ['toolbar', 44], ['tabbar', 36], ['statusbar', 24], ['bar', 56]]) {
    assert.match(dark, new RegExp(`--sms-${name}-height\\s*:\\s*${px}px\\s*;`),
      `--sms-${name}-height must be ${px}px in ${FILES.tokens}`)
  }
  assert.match(dark, /--sms-sidebar-w\s*:\s*260px\s*;/,
    '--sms-sidebar-w must default to 260px in ' + FILES.tokens)
}

function firstHeight (block) {
  const m = blockTopLevel(block).match(/(?:^|[;{])\s*height:\s*([^;]+);/)
  return m ? m[1].trim() : null
}

export function assertRegionHeights (tokens, appRootScss, titleBarScss) {
  assertHeightTokens(tokens)
  for (const [selector, name, px] of [['.toolbar', 'toolbar', 44], ['#tabbar', 'tabbar', 36], ['.statusbar', 'statusbar', 24]]) {
    const block = cssBlock(appRootScss, selector)
    assert.ok(block, `${FILES.appRootScss} has no ${selector} block — the region does not exist`)
    const got = firstHeight(block)
    const allowed = new RegExp(`^var\\(--sms-${name}-height\\b`)
    assert.ok(got === `${px}px` || (got !== null && allowed.test(got)),
      `${selector} must be ${px}px (or var(--sms-${name}-height)), got ${JSON.stringify(got)}`)
  }
  assert.match(titleBarScss, /\$titlebar-height:\s*32px/,
    `the title bar is not 32px (${FILES.titleBarScss})`)
}

/* ------------------------------------------------------------------ 3. sidebar width */

export function assertSidebarWidth (appRootScss, tokens) {
  assert.match(darkBlock(tokens), /--sms-sidebar-w\s*:\s*260px\s*;/,
    'the sidebar width token --sms-sidebar-w must default to 260px')
  assert.match(appRootScss, /--sidebar-w\s*:\s*var\(--sms-sidebar-w/,
    'appRoot must bind --sidebar-w to --sms-sidebar-w, so the drag and the design default cannot disagree')
  const block = cssBlock(appRootScss, '.sidebar')
  assert.ok(block, `${FILES.appRootScss} has no .sidebar block`)
  const own = blockTopLevel(block)
  const fixed = /(?:^|[;{\s])width:\s*(?!var\()\d+px/.exec(own)
  assert.equal(fixed, null,
    `the sidebar hard-codes a px width (${fixed?.[0]?.trim()}); it must take its width from --sidebar-w`)
  assert.match(own, /width:\s*var\(--sidebar-w\)/,
    'the sidebar must take its width from var(--sidebar-w)')
  assert.match(own, /flex:\s*0\s+0\s+var\(--sidebar-w\)/,
    'the sidebar must not grow or shrink past var(--sidebar-w)')
  const collapsed = cssBlock(appRootScss, '.sidebar.collapsed')
  assert.ok(collapsed, 'Ctrl+B has no collapsed sidebar rule (.sidebar.collapsed)')
  assert.match(collapsed, /width:\s*0(?:px)?\s*;/,
    'a collapsed sidebar must be width 0, not a hidden 260px column')
}

/**
 * The width the user can drag to. Checked by running the module, because "200 and 400 do not break"
 * is a behaviour, not a string: a clamp that accepts 199 or lets the panel grow is the defect.
 */
export function assertSidebarBounds (mod) {
  assert.ok(mod, 'smartssh/core/workspaceLayout.mjs is missing — the sidebar width has no testable clamp')
  assert.equal(mod.SIDEBAR_DEFAULT, 260, 'SIDEBAR_DEFAULT must be 260')
  assert.equal(mod.SIDEBAR_MIN, 200, 'SIDEBAR_MIN must be 200')
  assert.equal(mod.SIDEBAR_MAX, 400, 'SIDEBAR_MAX must be 400')
  for (const px of [200, 260, 400]) {
    assert.equal(mod.clampSidebarWidth(px), px, `clampSidebarWidth(${px}) must keep ${px}`)
  }
  assert.equal(mod.clampSidebarWidth(199), 200, 'a width below the minimum must clamp up to 200')
  assert.equal(mod.clampSidebarWidth(401), 400, 'a width above the maximum must clamp down to 400')
  assert.equal(mod.clampSidebarWidth(undefined), 260, 'an unset width must fall back to 260')
  assert.equal(mod.sidebarWidth({ width: 200 }), 200, '200px must be a usable sidebar width')
  assert.equal(mod.sidebarWidth({ width: 400 }), 400, '400px must be a usable sidebar width')
  assert.equal(mod.sidebarWidth({ width: 260, collapsed: true }), 0, 'Ctrl+B collapses the sidebar to 0')
}

/* ------------------------------------------------------------------ 4. selected row accent */

export function assertAccentBar (appRootScss) {
  const block = cssBlock(appRootScss, '.session-item.selected')
  assert.ok(block, 'no `.session-item.selected` rule: the sidebar cannot mark its selected row')
  // A bare `.session-item.selected` is two classes; the tree nests the row inside
  // `.sidebar .sidebar-tree`, whose base rule (three classes) sets `background: transparent` and
  // wins the cascade. VM 210 proved it: the 3px bar painted, the #1c2430 fill did not. The state
  // rule therefore has to be anchored on the #sidebar id (or nest `&.selected`) to outrank it.
  const at = appRootScss.indexOf(block)
  const lineStart = appRootScss.lastIndexOf('\n', at) + 1
  const selector = appRootScss.slice(lineStart, at + block.indexOf('{')).trim()
  assert.match(selector, /#sidebar\b|&\.selected/,
    `the selected-row rule must outrank the nested base rule, got "${selector}"`)
  assert.match(block, /box-shadow:\s*inset\s+3px\s+0\s+0(?:\s+0)?\s+var\(--sms-accent\)/,
    'the selected session row needs its 3px accent bar (box-shadow: inset 3px 0 0 0 var(--sms-accent))')
  assert.match(block, /background:\s*var\(--sms-selected\)/,
    'the selected session row needs the #1c2430 selected background (var(--sms-selected))')
}

/* ------------------------------------------------------------------ 5. activity dot */

export function assertActivityDot (tabHeaderPug, tabHeaderScss, tabHeaderTs, mod) {
  assert.match(tabHeaderPug, /activity-dot/,
    `the tab header has no activity-dot element (${FILES.tabHeaderPug})`)
  const block = cssBlock(tabHeaderScss, '.activity-dot')
  assert.ok(block, `the activity dot has no style (${FILES.tabHeaderScss})`)
  assert.match(block, /background:\s*var\(--sms-accent\)/,
    'the activity dot must be accent-coloured (var(--sms-accent))')
  assert.match(tabHeaderTs, /ACTIVITY_DOT_TTL_MS|setTimeout/,
    'the activity dot has no timer: a dot that never extinguishes claims activity that already stopped')
  assert.ok(mod, 'smartssh/core/workspaceLayout.mjs is missing — the dot lifetime is untestable')
  assert.equal(mod.ACTIVITY_DOT_TTL_MS, 3000, 'ACTIVITY_DOT_TTL_MS must be 3000 (the dot fades after 3s)')
}

/* ------------------------------------------------------------------ 6. proposal bar */

export function assertProposalBar (barTs, barScss, tokens) {
  const section = /<section\b[^>]*class="smartssh-bar"[^>]*>/.exec(barTs)
  assert.ok(section, 'the proposal bar <section class="smartssh-bar"> is missing')
  assert.match(section[0], /\bid=['"]proposal-bar['"]/,
    'the proposal bar needs the stable hook id="proposal-bar" (card item 1)')

  for (const label of ['批准', '略過', '全文']) {
    assert.match(barTs, new RegExp(`<button[^>]*aria-label="[^"]*${label}[^"]*"[^>]*>[^<]*${label}`),
      `the ${label} control with its aria-label is missing from the proposal bar`)
  }
  // The approve control is model-gated: a finished model lists no 'approve', so the template
  // cannot render a pressable 批准 after the command already ran.
  assert.match(barTs, /<button[^>]*\*ngIf=["']has\('approve'\)["']/,
    'the 批准 button is not gated on has(\'approve\') — a done proposal could still offer approve')

  assert.match(barScss, /min-height:\s*var\(--sms-bar-height\)/,
    'the proposal bar must be 56px (min-height: var(--sms-bar-height))')
  assert.match(darkBlock(tokens), /--sms-bar-height\s*:\s*56px\s*;/,
    '--sms-bar-height must be 56px')
}

/** Executed state and "no approve after approval", from the model the component renders. */
export function assertFinishedProposal (mod) {
  assert.ok(mod, 'smartssh/core/barModel.mjs is missing — the executed state is untestable')
  assert.equal(String(mod.statusLine({ state: 'exited', terminal: 'executed' })).split(' · ')[0], '已執行',
    'a finished proposal must read 已執行')
  assert.equal(mod.statusLine({ state: 'proposed' }), '',
    'a live proposal must not show a done sentence')
  const model = mod.barModel({ state: 'exited', terminal: 'executed', risk: 'read', autoRun: 'off' })
  assert.ok(Array.isArray(model.controls), 'barModel must expose its controls')
  assert.ok(!model.controls.includes('approve'), 'a finished proposal must not list a 批准 control')
  assert.equal(model.canApprove, false, 'a finished proposal must report canApprove: false')
}

/* ------------------------------------------------------------------ 7. status bar */

export function assertStatusBar (appRootPug, appRootTs, mod) {
  const at = appRootPug.indexOf('#statusbar')
  assert.notEqual(at, -1, 'the status bar region #statusbar is missing')
  const region = appRootPug.slice(at)
  for (const field of ['status-left', 'status-mid', 'status-right']) {
    assert.match(region, new RegExp(`class="${field}"`), `the status bar has no .${field} field`)
  }
  assert.ok(region.indexOf('status-left') < region.indexOf('status-mid') &&
    region.indexOf('status-mid') < region.indexOf('status-right'),
  'the status bar fields must read left → middle → right')
  for (const side of ['left', 'mid', 'right']) {
    assert.match(region, new RegExp(`\\{\\{\\s*status\\.${side}\\s*\\}\\}`),
      `the .status-${side} field does not render status.${side}`)
  }
  assert.match(region, /class="status-mid"[^>]*\[title\]="status\.midFull"/,
    'the relay URL field must show the full URL on hover ([title]="status.midFull")')
  assert.match(appRootTs, /statusModel\(/,
    'the status bar does not read its three fields from statusModel()')

  assert.ok(mod, 'smartssh/core/workspaceLayout.mjs is missing — the status bar text is untestable')
  const left = mod.statusModel({ user: 'root', host: 'test01', latencyMs: 12 })
  assert.equal(left.left, 'root@test01 · 12ms', 'the left field must read user@host · latency')
  const relay = 'https://smartssh.dentools.dev/v1/proposals'
  const mid = mod.statusModel({ relayUrl: relay })
  assert.equal(mid.midFull, relay, 'the middle field must keep the full relay URL for the tooltip')
  assert.ok(mid.mid.length < relay.length, 'the middle field must truncate the relay URL')
  const armed = mod.statusModel({ version: '1.0.258', armed: true })
  assert.match(armed.right, /^v1\.0\.258 · 已武裝$/, 'the right field must read vX · 已武裝 when armed')
  assert.match(mod.statusModel({ version: '1.0.258', armed: false }).right, /未武裝$/,
    'the right field must say 未武裝 when the relay is not armed')
}

/* ------------------------------------------------------------------ 8. palette + branding */

export const PALETTE = [
  '#0f1115', '#12161c', '#161a20', '#1c2430', '#242a33', '#e6e9ee',
  '#9aa4b2', '#3b82f6', '#2563eb', '#22c55e', '#f59e0b', '#ef4444',
]

export function assertPalette (tokens) {
  const dark = darkBlock(tokens)
  for (const hex of PALETTE) {
    const count = dark.split(hex.toLowerCase()).length - 1
    assert.equal(count, 1, `${hex} must be spelled exactly once in the dark token block, found ${count}`)
  }
  // The two new surfaces are named tokens, so a component never has to spell them.
  assert.match(dark, /--sms-sidebar\s*:\s*#12161c\s*;/, 'the new sidebar colour must be --sms-sidebar: #12161c')
  assert.match(dark, /--sms-selected\s*:\s*#1c2430\s*;/, 'the new selected colour must be --sms-selected: #1c2430')
  for (const found of tokens.match(HEX) ?? []) {
    assert.equal(found, found.toLowerCase(), `colour ${found} is not lowercase (second spelling)`)
  }
  const light = tokens.slice(tokens.indexOf('prefers-color-scheme: light'))
  for (const name of ['sidebar', 'selected']) {
    assert.match(light, new RegExp(`--sms-${name}\\s*:`), `the light variant does not redefine --sms-${name}`)
  }
}

export function assertNoTabby (titleBarPug, appRootPug, tabHeaderPug, barTs) {
  assert.match(titleBarPug, /Smart SSH/, 'the title bar lost the product name')
  for (const [file, text] of [
    [FILES.titleBarPug, titleBarPug],
    [FILES.appRootPug, appRootPug],
    [FILES.tabHeaderPug, tabHeaderPug],
    [FILES.barTs, barTs],
  ]) {
    assert.doesNotMatch(text, /Tabby/i, `the UI text in ${file} still mentions Tabby`)
  }
}

/* ================================================================================ live checks */

const tokens = read(FILES.tokens)
const appRootPug = read(FILES.appRootPug)
const appRootScss = read(FILES.appRootScss)
const tabHeaderPug = read(FILES.tabHeaderPug)
const tabHeaderScss = read(FILES.tabHeaderScss)
const barTs = read(FILES.barTs)
const barScss = read(FILES.barScss)

test('the six workspace regions exist in order: titlebar, toolbar, sidebar, tabbar, terminal, statusbar', () => {
  assert.doesNotThrow(() => assertRegions(appRootPug))
})

test('region heights are 32 / 44 / 36 / 24 with a 56px proposal bar and a 260px sidebar', () => {
  assert.doesNotThrow(() => assertRegionHeights(tokens, appRootScss, read(FILES.titleBarScss)))
})

test('the sidebar takes its width from --sidebar-w and never from a fixed px value', () => {
  assert.doesNotThrow(() => assertSidebarWidth(appRootScss, tokens))
})

test('sidebar width clamps to 200–400 and collapses to 0', () => {
  assert.doesNotThrow(() => assertSidebarBounds(layout))
})

test('the selected session row carries the 3px accent rule on the selected background', () => {
  assert.doesNotThrow(() => assertAccentBar(appRootScss))
})

test('the tab header renders a 3s accent-coloured activity dot', () => {
  assert.doesNotThrow(() => assertActivityDot(tabHeaderPug, tabHeaderScss, read(FILES.tabHeaderTs), layout))
})

test('the proposal bar is #proposal-bar, 56px, with three labelled actions', () => {
  assert.doesNotThrow(() => assertProposalBar(barTs, barScss, tokens))
})

test('a finished proposal reads 已執行 and offers no approve', () => {
  assert.doesNotThrow(() => assertFinishedProposal(bar))
})

test('the status bar reads user@host · latency, relay URL, version · armed', () => {
  assert.doesNotThrow(() => assertStatusBar(appRootPug, read(FILES.appRootTs), layout))
})

test('all twelve palette values are spelled once, lowercase, in the token file', () => {
  assert.doesNotThrow(() => assertPalette(tokens))
})

test('no Tabby branding in the workspace chrome', () => {
  assert.doesNotThrow(() => assertNoTabby(read(FILES.titleBarPug), appRootPug, tabHeaderPug, barTs))
})

/* ================================================================================ mutants */

test('mutant: deleting the sidebar region turns the region check red', () => {
  assert.doesNotThrow(() => assertRegions(appRootPug))
  const mutant = withoutLines(appRootPug, '#sidebar')
  assert.ok(mutant.removed >= 1, 'the mutant must actually remove the #sidebar element')
  assert.throws(() => assertRegions(mutant.text), /sidebar region has no stable hook/)
})

test('mutant: deleting the 3px accent rule turns the accent check red', () => {
  assert.doesNotThrow(() => assertAccentBar(appRootScss))
  const mutant = appRootScss.replace(/^.*inset 3px 0 0 0 var\(--sms-accent\).*$/m, '')
  assert.notEqual(mutant, appRootScss, 'the mutant must actually remove the 3px inset rule')
  assert.throws(() => assertAccentBar(mutant), /3px accent bar/)
})

test('mutant: an unscoped selected rule loses to the nested base and turns the accent check red', () => {
  assert.doesNotThrow(() => assertAccentBar(appRootScss))
  const mutant = appRootScss.replace('#sidebar .session-item.selected', '.session-item.selected')
  assert.notEqual(mutant, appRootScss, 'the mutant must actually drop the #sidebar scope')
  assert.throws(() => assertAccentBar(mutant), /outrank the nested base rule/)
})

test('mutant: deleting the activity-dot element turns the dot check red', () => {
  assert.doesNotThrow(() => assertActivityDot(tabHeaderPug, tabHeaderScss, read(FILES.tabHeaderTs), layout))
  const mutant = withoutLines(tabHeaderPug, 'activity-dot')
  assert.ok(mutant.removed >= 1, 'the mutant must actually remove the activity-dot element')
  assert.throws(() => assertActivityDot(mutant.text, tabHeaderScss, read(FILES.tabHeaderTs), layout),
    /no activity-dot element/)
})

test('mutant: a fixed sidebar width turns the width check red', () => {
  assert.doesNotThrow(() => assertSidebarWidth(appRootScss, tokens))
  const mutant = appRootScss
    .replace('width: var(--sidebar-w);', 'width: 260px;')
    .replace('flex: 0 0 var(--sidebar-w);', 'flex: 0 0 260px;')
  assert.notEqual(mutant, appRootScss, 'the mutant must actually replace --sidebar-w with a fixed 260px')
  assert.throws(() => assertSidebarWidth(mutant, tokens), /hard-codes a px width|var\(--sidebar-w\)/)
})

test('mutant: dropping a new palette value turns the palette check red', () => {
  assert.doesNotThrow(() => assertPalette(tokens))
  const mutant = tokens.replace('    --sms-sidebar: #12161c;\n', '')
  assert.notEqual(mutant, tokens, 'the mutant must actually delete the #12161c token')
  assert.throws(() => assertPalette(mutant), /#12161c/)
})

/* ================================================ split-wrapper session resolution (runtime fix)
 *
 * The VM 210 run proved the layout renders, but two live indicators stayed dark: the tab activity
 * dot and the title bar's relay chip. Both read per-session members off `this.tab` /
 * `app.activeTab`, which are always `SplitTabComponent` wrappers (AppService.wrapAndAddTab) and
 * carry none of them. These assertions pin the resolution that fixes it:
 *   1. behaviour — `resolveSessionTab()` walks a wrapper (nested, focused, cyclic) to the leaf;
 *   2. wiring — the tab header and the title bar call it before reading session state.
 * A source-only check would pass on a helper nobody calls, and a behaviour-only check would pass on
 * components that still read the wrapper, so both live here.
 */

function assertSessionResolution (mjs, tabHeaderTs, titleBarTs) {
  assert.ok(mjs, 'smartssh/core/workspaceLayout.mjs must exist')
  assert.equal(typeof mjs.resolveSessionTab, 'function',
    'workspaceLayout.mjs must export resolveSessionTab() to see through a split wrapper')

  const leaf = { id: 'leaf', binaryOutput$: {}, smartsshConnection: 'online' }
  const wrapper = { id: 'wrapper', getAllTabs: () => [leaf] }
  assert.equal(mjs.resolveSessionTab(wrapper), leaf,
    'a SplitTabComponent wrapper must resolve to the leaf tab that owns the session')
  assert.equal(mjs.resolveSessionTab(leaf), leaf,
    'a leaf tab is its own session tab')
  assert.equal(mjs.resolveSessionTab(null), null,
    'no tab resolves to no session tab')

  const a = { id: 'a' }
  const b = { id: 'b' }
  const inner = { id: 'inner', getAllTabs: () => [a, b], focusedTab: b }
  const outer = { id: 'outer', getAllTabs: () => [inner], focusedTab: inner }
  assert.equal(mjs.resolveSessionTab(outer), b,
    'a nested 4-pane split resolves to the focused leaf pane')

  const cyclic = { id: 'cyclic', getAllTabs: () => [cyclic] }
  assert.equal(mjs.resolveSessionTab(cyclic), null,
    'a cyclic split tree resolves to null instead of hanging')

  assert.match(tabHeaderTs, /resolveSessionTab\(this\.tab\)/,
    'the tab header must resolve its SplitTabComponent wrapper before subscribing to output')
  assert.doesNotMatch(tabHeaderTs, /\(this\.tab as any\)\?\.binaryOutput\$/,
    'the tab header must not read binaryOutput$ off the split wrapper')
  assert.match(tabHeaderTs, /initialized\$/,
    'a restored split wrapper gets its panes after the header exists, so the header must re-wire when the split reports them')
  assert.match(tabHeaderTs, /wiredTab/,
    'the re-wire must be idempotent (one subscription per leaf), or every split event double-counts output')
  assert.match(titleBarTs, /resolveSessionTab\(this\.app\.activeTab\)/,
    'the title bar must resolve the active split wrapper before reading the relay chips')
  assert.doesNotMatch(titleBarTs, /activeTab as any as SmartsshTabState/,
    'the title bar must not read smartsshConnection off the split wrapper')
}

test('a split wrapper resolves to the leaf tab that owns the session', () => {
  assert.doesNotThrow(() => assertSessionResolution(layout, read(FILES.tabHeaderTs), read(FILES.titleBarTs)))
})

test('mutant: reading session state off the split wrapper turns the resolver check red', () => {
  const tabHeaderTs = read(FILES.tabHeaderTs)
  const titleBarTs = read(FILES.titleBarTs)
  assert.doesNotThrow(() => assertSessionResolution(layout, tabHeaderTs, titleBarTs))

  const mutantHeader = tabHeaderTs
    .replace('resolveSessionTab(this.tab) ?? this.tab', 'this.tab as any')
  assert.notEqual(mutantHeader, tabHeaderTs, 'the mutant must actually drop the wrapper resolution')
  assert.throws(() => assertSessionResolution(layout, mutantHeader, titleBarTs),
    /must resolve its SplitTabComponent wrapper/)

  const mutantTitle = titleBarTs
    .replace('const active: any = resolveSessionTab(this.app.activeTab)', 'const active: any = this.app.activeTab')
  assert.notEqual(mutantTitle, titleBarTs, 'the mutant must actually drop the title-bar resolution')
  assert.throws(() => assertSessionResolution(layout, tabHeaderTs, mutantTitle),
    /must resolve the active split wrapper/)

  const mutantRewire = tabHeaderTs.replace(/for \(const stream of \[container\?\.initialized\$[^\n]*\n/, '\n')
  assert.notEqual(mutantRewire, tabHeaderTs, 'the mutant must actually drop the split re-wire')
  assert.throws(() => assertSessionResolution(layout, mutantRewire, titleBarTs),
    /must re-wire when the split reports them/)
})
