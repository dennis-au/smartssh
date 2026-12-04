// contract: v60
// ui-redesign.test.mjs — the redesign's machine-checkable half (t_1660fd9e).
//
// The card names four things a Linux run can prove without an exe:
//   1. the nine colours exist in ONE token file and are used consistently (no second spelling, no
//      component that hard-codes a hex);
//   2. the proposal bar's three buttons carry aria-labels (批准 / 略過 / 全文);
//   3. the finished bar renders the string `已執行` through a success chip class;
//   4. Settings → Hermes 連線 has three titled groups.
// Plus the chrome/terminal numbers the design fixes (32px title bar, 56px bar, 28px tab bar, 8px
// terminal inset, 14px/1.45 mono).
//
// Every assertion is a pure function over source TEXT, so the mutants at the bottom drive the very
// same code the real checks use: deleting a colour token or an aria-label has to turn this file red,
// otherwise the check is decoration.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

const FILES = {
  tokens: 'app/src/smartssh-theme.scss',
  globalScss: 'app/src/global.scss',
  barTs: 'tabby-terminal/src/components/smartsshBar.component.ts',
  barScss: 'tabby-terminal/src/components/smartsshBar.component.scss',
  barModel: 'smartssh/core/barModel.mjs',
  settingsPug: 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug',
  settingsScss: 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.scss',
  titleBarPug: 'tabby-core/src/components/titleBar.component.pug',
  titleBarScss: 'tabby-core/src/components/titleBar.component.scss',
  windowControlsPug: 'tabby-core/src/components/windowControls.component.pug',
  windowControlsScss: 'tabby-core/src/components/windowControls.component.scss',
  tabHeaderScss: 'tabby-core/src/components/tabHeader.component.scss',
  terminalScss: 'tabby-terminal/src/components/baseTerminalTab.component.scss',
  terminalConfig: 'tabby-terminal/src/config.ts',
  xtermFrontend: 'tabby-terminal/src/frontends/xtermFrontend.ts',
  windowTs: 'app/lib/window.ts',
  appIndex: 'app/lib/index.ts',
}

/** The Windows runner checks out CRLF; every assertion here is about tokens, not byte layout. */
const read = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

/**
 * The palette, exactly as the card writes it. Lowercase, full six-digit form: `#3B82F6` is a second
 * spelling of `#3b82f6`, and a codebase with two spellings cannot be searched.
 */
export const REQUIRED_COLOURS = [
  ['bg', '#0f1115'],
  ['panel', '#161a20'],
  ['border', '#242a33'],
  ['fg', '#e6e9ee'],
  ['fg-dim', '#9aa4b2'],
  ['accent', '#3b82f6'],
  ['accent-hover', '#2563eb'],
  ['success', '#22c55e'],
  ['warn', '#f59e0b'],
  ['danger', '#ef4444'],
]

const HEX = /#[0-9a-fA-F]{3,8}\b/g

/* ------------------------------------------------------------------ 1. tokens */

/** Map `--sms-name` → its value in the DARK block (everything before the light media query). */
function darkBlock (text) {
  const at = text.indexOf('prefers-color-scheme: light')
  return at === -1 ? text : text.slice(0, at)
}

function tokenMap (text) {
  const map = {}
  for (const match of darkBlock(text).matchAll(/--sms-([a-z0-9-]+)\s*:\s*(#[0-9a-f]{6})\s*;/g)) {
    if (!(match[1] in map)) map[match[1]] = match[2]
  }
  return map
}

export function assertTokens (text) {
  const map = tokenMap(text)

  for (const [name, hex] of REQUIRED_COLOURS) {
    assert.ok(name in map, `token --sms-${name} is missing from ${FILES.tokens}`)
    assert.equal(map[name], hex, `--sms-${name} must be ${hex}, got ${JSON.stringify(map[name])}`)
    const count = text.split(hex).length - 1
    assert.equal(count, 1, `${hex} (--sms-${name}) must be written exactly once, found ${count}`)
  }

  // One colour, one spelling: no uppercase hex anywhere, and no value repeated under another name.
  const all = text.match(HEX) ?? []
  for (const found of all) {
    assert.equal(found, found.toLowerCase(), `colour ${found} is not lowercase (second spelling)`)
  }
  const seen = new Map()
  for (const found of all) {
    if (seen.has(found)) {
      assert.fail(`colour ${found} is written twice (${seen.get(found)} and again) — one colour, one token`)
    }
    seen.set(found, found)
  }

  // A light variant that follows the OS, with every token redefined (a missing one inherits a dark
  // value and renders dark-on-light).
  assert.match(text, /@media\s*\(prefers-color-scheme:\s*light\)/, 'the light variant media query is missing')
  const light = text.slice(text.indexOf('prefers-color-scheme: light'))
  for (const [name] of REQUIRED_COLOURS) {
    assert.match(light, new RegExp(`--sms-${name}\\s*:\\s*#[0-9a-f]{6}`),
      `the light variant does not redefine --sms-${name}`)
  }
}

/** A component may not spell a colour itself: no raw hex, only var(--sms-*). */
export function assertNoRawHex (text, where) {
  const found = text.match(HEX)
  assert.equal(found, null, `${where} hard-codes a colour (${found?.[0]}); use var(--sms-*)`)
}

/* ------------------------------------------------------------------ 2. proposal bar */

export function assertBarContract (ts, scss) {
  const section = /<section\b[^>]*class="smartssh-bar"[\s\S]*?>/.exec(ts)
  assert.ok(section, 'the proposal bar <section class="smartssh-bar"> is missing')
  assert.match(section[0], /aria-label="[^"]*"/, 'the bar section has no aria-label')

  // The three actions, each with an accessible name. The approve/skip literals are additionally
  // pinned by smartssh/verify/a11y.test.mjs, so a rename cannot silently drop the label.
  for (const [label, needles] of [
    ['批准', [/aria-label="批准（Approve）"/]],
    ['略過', [/aria-label="略過（Skip · 拒絕）"/]],
    ['全文', [/aria-label="全文（Full text）"/]],
  ]) {
    const button = new RegExp(`<button[^>]*aria-label="[^"]*${label}[^"]*"[^>]*>[^<]*${label}`).exec(ts)
    assert.ok(button, `the ${label} button with its aria-label is missing from the bar template`)
    for (const needle of needles) assert.match(ts, needle, `${label} aria-label must be exactly ${needle}`)
  }

  // Geometry and typography from the card.
  assert.match(scss, /min-height:\s*var\(--sms-bar-height\)/, 'the bar must be at least 56px (--sms-bar-height)')
  assert.match(scss, /border-radius:\s*var\(--sms-radius-bar\)/, 'the bar must use the 10px --sms-radius-bar')
  assert.match(scss, /box-shadow:\s*var\(--sms-shadow-bar\)/, 'the bar has no shadow token')
  assert.match(scss, /border:\s*1px solid var\(--sms-border\)/, 'the bar needs its 1px border')
  assert.match(scss, /background:\s*var\(--sms-panel\)/, 'the bar needs the panel background')
  assert.match(scss, /-webkit-line-clamp:\s*3/, 'the command must clamp at three lines')
  assert.match(scss, /font-size:\s*14px/, 'the command is 14px')
  assert.match(scss, /font-family:\s*var\(--sms-font-mono\)/, 'the command must use the mono stack')
  assert.match(scss, /line-height:\s*1\.45/, 'the command line height is 1.45')

  // The badge is accent-coloured with a 10px radius.
  assert.match(scss, /\.badge\s*\{[^}]*border-radius:\s*10px/s, 'the 「Hermes 提案」 badge needs a 10px radius')
  assert.match(scss, /\.badge\s*\{[^}]*background:\s*var\(--sms-accent\)/s, 'the badge must be accent-coloured')
  assert.match(ts, /Hermes 提案/, 'the badge text is missing')

  // Three interaction states, and the approve button is solid accent with white text.
  for (const state of [':hover', ':active', ':focus-visible']) {
    assert.match(scss, new RegExp(`\\${state}`), `the buttons have no ${state} state`)
  }
  assert.match(scss, /outline:\s*2px solid var\(--sms-accent\)/, 'the focus ring must be 2px accent')
  assert.match(scss, /\.btn\.approve\s*\{[^}]*background:\s*var\(--sms-accent\)[^}]*color:\s*white/s,
    '批准 must be solid accent with white text')
}

/* ------------------------------------------------------------------ 3. executed terminal state */

export function assertExecutedState (ts, modelText) {
  // The sentence is the service's (barModel), not a literal in the template — one wording.
  assert.match(modelText, /executed:\s*'已執行'/, 'barModel no longer maps the executed outcome to 已執行')
  assert.match(ts, /class="chip done-chip"/, 'the finished bar has no done-chip element')
  assert.match(ts, /\{\{\s*statusLine\s*\}\}/, 'the done chip does not render the service status line')
  assert.match(ts, /\[attr\.data-terminal\]="terminalOutcome"/, 'the done chip does not carry the terminal outcome')
  assert.match(ts, /class\.is-done/, 'the bar cannot mark itself as finished')
  // 批准 must be gated on the model's control list: a finished model lists none (models.test pins
  // the same rule), so the template cannot render a pressable 批准 in a terminal state.
  assert.match(ts, /<button[^>]*\*ngIf="has\('approve'\)"/, 'the approve button is no longer model-gated')
}

/* ------------------------------------------------------------------ 4. settings */

export function assertSettingsGroups (pug) {
  // Contract change (agent command path, 2026-12-04): 「允許的目標」 is the fourth group, and it is
  // where the operator configures the allowlist. The old shape had three groups and no UI at all.
  for (const title of ['Relay 位址', 'Profile', '憑證', '允許的目標']) {
    assert.match(pug, new RegExp(`h4[^\\n]*${title}`), `the 「${title}」 group title is missing`)
  }
  const groups = [...pug.matchAll(/section\.settings-group/g)]
  assert.equal(groups.length, 4, `expected four settings groups, found ${groups.length}`)

  // Every group states what it is for.
  const descs = [...pug.matchAll(/p\.group-desc/g)]
  assert.equal(descs.length, 4, `every group needs one line of explanation, found ${descs.length}`)

  // The picker's three states, and the verdict chip.
  for (const state of ['loading', 'empty', 'error']) {
    assert.match(pug, new RegExp(`profileState === "${state}"`), `the profile picker has no ${state} state`)
  }
  assert.match(pug, /class\.chip-success/, 'the connection verdict has no success chip')
  assert.match(pug, /class\.chip-danger/, 'the connection verdict has no danger chip')
  assert.match(pug, /data-hermes-status/, 'the verdict code is no longer rendered')
  assert.match(pug, /type='password'/, 'the token field is not masked')
  // The token hint is DYNAMIC (card t_926df9c8): a static 「已設定（留空＝保留）」 beside a status that says
  // 「尚未設定 relay token」 made the page contradict itself in v1.0.255. The template must read the
  // sentence from the page model, and the model — not the template — owns the wording.
  assert.match(pug, /\.description \{\{view\.token\.label\}\}/,
    'the token hint is not read from the page model')
  assert.ok(!/^[ \t]*\.description[ \t]+已設定/m.test(pug),
    'the token hint is a static sentence again — it can no longer follow the stored-token state')
  assert.match(read('smartssh/core/settingsView.mjs'), /已設定（留空＝保留）/,
    'the model lost the saved-token wording')
}

/* ------------------------------------------------------------------ 5. title bar */

export function assertTitleBar (pug, scss, controlsPug, controlsScss) {
  assert.match(scss, /\$titlebar-height:\s*32px/, 'the title bar is not 32px')
  assert.match(scss, /-webkit-app-region:\s*drag/, 'the title bar is not draggable')
  assert.match(controlsScss, /-webkit-app-region:\s*no-drag/, 'window controls must opt out of dragging')
  assert.match(pug, /Smart SSH/, 'the title bar lost its product name')
  assert.match(pug, /window-icon/, 'the title bar has no SmartSSH icon')
  assert.match(pug, /window-controls/, 'the title bar has no window controls')
  for (const label of ['最小化', '最大化', '關閉']) {
    assert.match(controlsPug, new RegExp(`aria-label='${label}`), `the ${label} control has no aria-label`)
  }
}

/* ------------------------------------------------------------------ 6. terminal + tab bar */

export function assertTerminalChrome (terminalScss, configTs, xtermTs, tabScss) {
  assert.match(terminalScss, /margin:\s*8px/, 'the terminal inset is not 8px')
  assert.match(configTs, /lineHeight:\s*1\.45/, 'the terminal line height default is not 1.45')
  assert.match(xtermTs, /configuredLineHeight/, 'xtermFrontend ignores terminal.lineHeight')
  assert.match(configTs, /font:\s*'Cascadia Mono, Consolas'/, 'the Windows terminal font is not Cascadia Mono, Consolas')
  assert.match(configTs, /fontSize:\s*14/, 'the terminal font size is not 14')

  assert.match(tabScss, /\$tabs-height:\s*28px/, 'the tab bar is not 28px')
  assert.match(tabScss, /&\.active\s*\{[^}]*box-shadow:\s*inset 0 -2px 0 0 var\(--sms-accent\)/s,
    'the selected tab has no 2px accent underline')
  assert.match(tabScss, /\.conn-dot\s*\{[^}]*background:\s*var\(--sms-success\)/s,
    'the tab status dot is not success-coloured')
  assert.match(tabScss, /&\.disconnected\s*\{\s*background:\s*var\(--sms-danger\)/,
    'the disconnected dot is not danger-coloured')
}

/* ------------------------------------------------------------------ 7. Mica */

export function assertMicaGuarded (windowTs) {
  assert.match(windowTs, /setBackgroundMaterial\('mica'\)/, 'the Windows 11 Mica call is missing')
  // The call must be inside a try/catch: an unguarded throw kills the window before it shows.
  const call = windowTs.indexOf("setBackgroundMaterial('mica')")
  const before = windowTs.slice(Math.max(0, call - 400), call)
  const after = windowTs.slice(call, call + 400)
  assert.match(before, /try\s*\{/, 'the Mica call is not inside a try block')
  assert.match(after, /catch/, 'the Mica call has no catch — a refused material would crash the window')
  assert.match(windowTs, /mica: unsupported/, 'a refused Mica is not reported as unsupported')
  assert.match(windowTs, /mica: applied/, 'an applied Mica is not reported')
}

/* ------------------------------------------------------------------ 8. contrast */

function channel (value) {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function luminance (hex) {
  const n = parseInt(hex.slice(1), 16)
  return 0.2126 * channel((n >> 16) & 0xff) + 0.7152 * channel((n >> 8) & 0xff) + 0.0722 * channel(n & 0xff)
}

export function contrast (a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

export function assertBodyContrast (text) {
  const map = tokenMap(text)
  for (const [fg, bg] of [['fg', 'bg'], ['fg', 'panel'], ['fg-dim', 'bg'], ['fg-dim', 'panel']]) {
    const ratio = contrast(map[fg], map[bg])
    assert.ok(ratio >= 4.5, `--sms-${fg} on --sms-${bg} is ${ratio.toFixed(2)}:1, below 4.5:1`)
  }
  // The accent is used for text (badge rule/links) as well as fill.
  const accentOnBg = contrast(map.accent, map.bg)
  assert.ok(accentOnBg >= 4.5, `--sms-accent on --sms-bg is ${accentOnBg.toFixed(2)}:1, below 4.5:1`)
}

/**
 * Dark is the product default. Chromium maps `prefers-color-scheme` onto the OS/user setting, so on
 * a light Windows profile the redesign would ship as the light variant and the operator would never
 * see the palette this card specifies. The main process therefore pins `nativeTheme.themeSource`,
 * and following the OS scheme stays an explicit opt-in rather than the default.
 */
export function assertDarkDefault (src) {
  assert.match(src, /nativeTheme\.themeSource = /, 'app/lib/index.ts must set nativeTheme.themeSource')
  assert.match(src, /SMARTSSH_THEME_SOURCE \?\? 'dark'/, 'the theme source must default to dark')
  assert.match(src, /themeSource === 'system'/, 'system must stay an explicit opt-in')
  assert.doesNotMatch(src, /themeSource = 'light';?\n/, 'light must not be forced')
  assert.match(src, /\[smartssh\] theme: /, 'the effective theme must be logged for acceptance evidence')
}

/* ================================================================================ live checks */

const tokens = read(FILES.tokens)
const barTs = read(FILES.barTs)
const barScss = read(FILES.barScss)
const settingsPug = read(FILES.settingsPug)

test('one token file carries the nine colours, spelled once each', () => {
  assert.doesNotThrow(() => assertTokens(tokens))
})

test('the light variant redefines every token', () => {
  const light = tokens.slice(tokens.indexOf('prefers-color-scheme: light'))
  assert.ok(light.length > 0)
  for (const [name] of REQUIRED_COLOURS) {
    assert.match(light, new RegExp(`--sms-${name}\\s*:`), `light variant misses --sms-${name}`)
  }
})

test('SmartSSH components never hard-code a colour', () => {
  for (const file of [FILES.barScss, FILES.settingsScss, FILES.titleBarScss, FILES.windowControlsScss, FILES.tabHeaderScss, FILES.globalScss]) {
    assert.doesNotThrow(() => assertNoRawHex(read(file), file))
  }
})

test('the proposal bar carries badge, mono command and the three labelled actions', () => {
  assert.doesNotThrow(() => assertBarContract(barTs, barScss))
})

test('a finished proposal shows 已執行 through a success chip and loses 批准', () => {
  assert.doesNotThrow(() => assertExecutedState(barTs, read(FILES.barModel)))
})

test('Settings → Hermes 連線 has three titled groups and a three-state picker', () => {
  assert.doesNotThrow(() => assertSettingsGroups(settingsPug))
})

test('the title bar is 32px, draggable, and its controls are labelled', () => {
  assert.doesNotThrow(() => assertTitleBar(
    read(FILES.titleBarPug), read(FILES.titleBarScss),
    read(FILES.windowControlsPug), read(FILES.windowControlsScss),
  ))
})

test('terminal inset, line height, mono font and 28px tab bar match the spec', () => {
  assert.doesNotThrow(() => assertTerminalChrome(
    read(FILES.terminalScss), read(FILES.terminalConfig), read(FILES.xtermFrontend), read(FILES.tabHeaderScss),
  ))
})

test('Mica is attempted on Windows 11 and a refusal cannot crash the window', () => {
  assert.doesNotThrow(() => assertMicaGuarded(read(FILES.windowTs)))
})

test('body text meets 4.5:1 against the surfaces it sits on', () => {
  assert.doesNotThrow(() => assertBodyContrast(tokens))
})

test('dark is the product default and the light variant stays an opt-in', () => {
  assert.doesNotThrow(() => assertDarkDefault(read(FILES.appIndex)))
})

test('every tab-bar toolbar button carries a name for assistive tech', () => {
  const pug = read('tabby-core/src/components/appRoot.component.pug')
  const toolbarButtons = pug.match(/button\.btn\.btn-secondary\.btn-tab-bar\([\s\S]*?\n\s*\)/g) ?? []
  assert.ok(toolbarButtons.length >= 3, `expected the tab-bar toolbar buttons, found ${toolbarButtons.length}`)
  for (const block of toolbarButtons) {
    assert.match(block, /\[attr\.aria-label\]='/, 'a toolbar button has no aria-label: ' + block.replace(/\s+/g, ' ').slice(0, 90))
  }
})

test('mutant: a toolbar button without its aria-label turns the accessibility check red', () => {
  const pug = read('tabby-core/src/components/appRoot.component.pug')
  const mutant = pug.replace("                        [attr.aria-label]='button.label',\n", '')
  assert.notEqual(mutant, pug)
  const blocks = mutant.match(/button\.btn\.btn-secondary\.btn-tab-bar\([\s\S]*?\n\s*\)/g) ?? []
  assert.ok(blocks.some(b => !/\[attr\.aria-label\]='/.test(b)), 'the mutant must be detected')
})

/* ================================================================================ mutants */

test('mutant: deleting a colour token turns the token check red', () => {
  assert.doesNotThrow(() => assertTokens(tokens))
  const mutant = tokens.replace('    --sms-accent: #3b82f6;\n', '')
  assert.notEqual(mutant, tokens, 'the mutant removal must actually change the file')
  assert.throws(() => assertTokens(mutant), /--sms-accent is missing/)
})

test('mutant: a second spelling (uppercase) of a colour is rejected', () => {
  const mutant = tokens.replace('--sms-success: #22c55e;', '--sms-success: #22C55E;')
  assert.notEqual(mutant, tokens)
  assert.throws(() => assertTokens(mutant), /lowercase|missing/)
})

test('mutant: duplicating a colour under a second name is rejected', () => {
  // A brand-new token that re-uses an existing colour is the "two spellings of one colour" defect.
  const mutant = tokens.replace('    --sms-shadow-bar:', '    --sms-dup: #ef4444;\n    --sms-shadow-bar:')
  assert.notEqual(mutant, tokens)
  // The per-token count check fires first ("written exactly once"); the global scan says "written twice".
  assert.throws(() => assertTokens(mutant), /written exactly once|written twice/)
})

test('mutant: deleting an aria-label turns the bar check red', () => {
  for (const label of ['批准（Approve）', '略過（Skip · 拒絕）', '全文（Full text）']) {
    const mutant = barTs.replace(` aria-label="${label}"`, '')
    assert.notEqual(mutant, barTs, `the mutant removal of ${label} must change the source`)
    assert.throws(() => assertBarContract(mutant, barScss), /aria-label|is missing/,
      `a bar without the ${label} aria-label must fail here`)
  }
})

test('mutant: removing the done chip turns the executed-state check red', () => {
  const mutant = barTs.replace('class="chip done-chip"', 'class="chip"')
  assert.notEqual(mutant, barTs)
  assert.throws(() => assertExecutedState(mutant, read(FILES.barModel)), /done-chip/)
})

test('mutant: dropping the 已執行 wording from the model turns the check red', () => {
  const model = read(FILES.barModel)
  const mutant = model.replace("executed: '已執行',", "executed: '',")
  assert.notEqual(mutant, model)
  assert.throws(() => assertExecutedState(barTs, mutant), /已執行/)
})

test('mutant: deleting a settings group title turns the settings check red', () => {
  for (const title of ['Relay 位址', 'Profile', '憑證']) {
    const mutant = settingsPug.replace(new RegExp(`h4\\.group-title[^\\n]*${title}`), 'h4.group-title')
    assert.notEqual(mutant, settingsPug, `the mutant removal of ${title} must change the template`)
    assert.throws(() => assertSettingsGroups(mutant), /group title is missing/,
      `a Settings page without the ${title} group must fail here`)
  }
})

test('mutant: a hard-coded colour in a component turns the token check red', () => {
  const mutant = `${barScss}\n.leak { color: #ff0000; }\n`
  assert.throws(() => assertNoRawHex(mutant, 'bar'), /hard-codes a colour/)
})

test('mutant: a 30px title bar or a non-draggable strip turns the chrome check red', () => {
  const scss = read(FILES.titleBarScss)
  const small = scss.replace('$titlebar-height: 32px', '$titlebar-height: 30px')
  assert.throws(() => assertTitleBar(read(FILES.titleBarPug), small, read(FILES.windowControlsPug), read(FILES.windowControlsScss)),
    /not 32px/)
  const still = scss.replaceAll('-webkit-app-region: drag;', '')
  assert.throws(() => assertTitleBar(read(FILES.titleBarPug), still, read(FILES.windowControlsPug), read(FILES.windowControlsScss)),
    /not draggable/)
})

test('mutant: an unguarded Mica call turns the chrome check red', () => {
  const guarded = read(FILES.windowTs)
  const mutant = guarded.replace('try {\n            win.setBackgroundMaterial', 'win.setBackgroundMaterial')
  assert.notEqual(mutant, guarded, 'the mutant must remove the try wrapper')
  assert.throws(() => assertMicaGuarded(mutant), /try block|catch/)
})

test('mutant: falling back to the OS scheme instead of dark turns the theme check red', () => {
  const src = read(FILES.appIndex)
  const mutant = src.replace("SMARTSSH_THEME_SOURCE ?? 'dark'", "SMARTSSH_THEME_SOURCE ?? 'system'")
  assert.notEqual(mutant, src, 'the mutant must change the default')
  assert.throws(() => assertDarkDefault(mutant), /default to dark/)
})
