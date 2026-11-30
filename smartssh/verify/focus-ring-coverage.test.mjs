// contract: v60
// focus-ring-coverage.test.mjs — UAT v1.0.256 J3: "部分控件有、部分冇".
//
// The UAT walked the app with Tab and measured `outlineWidth` on every stop:
//   視窗三粒掣      outline 2px rgb(59,130,246)   ✓
//   分頁選項 / 關閉分頁 / New terminal           outlineWidth 0, box-shadow none   ✗
//
// A per-component ring is how the gap appeared in the first place, so the fix is a single global
// `:focus-visible` rule over every focusable element plus a ring on the component classes that
// paint their own chrome (tab, tab-strip buttons, Settings controls). This file asserts both, and
// asserts the colour is the design token whose value is #3b82f6 (rgb(59,130,246), the value the UAT
// measured on the controls that DID work).
//
// Mutation: delete one of the rules below and this file goes red (checked by hand; output is in the
// task handoff).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(REPO, path), 'utf8').replace(/\r\n/g, '\n')

/** The ring the UAT measured on the controls that worked: 2 px, #3b82f6. */
const RING = /outline:\s*2px\s+solid\s+var\(--sms-accent\)/
const FOCUS_VISIBLE = /:focus-visible/

/** Every stylesheet that paints a focusable control the UAT walked past. */
const SURFACES = {
  'global fallback (every control)': 'app/src/global.scss',
  'proposal bar buttons': 'tabby-terminal/src/components/smartsshBar.component.scss',
  'window controls': 'tabby-core/src/components/windowControls.component.scss',
  'tab header (options / close)': 'tabby-core/src/components/tabHeader.component.scss',
  'tab strip buttons': 'tabby-core/src/components/appRoot.component.scss',
  'settings inputs and buttons': 'tabby-settings/src/components/settingsTab.component.scss',
}

test('the accent token the ring uses really is #3b82f6', () => {
  const theme = read('app/src/smartssh-theme.scss')
  assert.match(theme, /--sms-accent:\s*#3b82f6/, 'the dark theme accent must be #3b82f6 (rgb(59,130,246))')
})

test('one global rule covers every focusable element, including the ones with no component ring', () => {
  const scss = read('app/src/global.scss')
  // The rule that owns the global ring: its selector list ends at `{`, its body at the first `}`.
  const rule = /(?:button:focus-visible[\s\S]{0,400}?)\{[\s\S]{0,400}?\}/.exec(scss)
  assert.ok(rule, 'global.scss must contain a :focus-visible rule naming button')
  const block = rule[0]
  for (const selector of ['button', 'input', 'select', 'textarea', 'a[href]']) {
    assert.ok(block.includes(selector), `the global focus ring must cover ${selector}`)
  }
  assert.match(block, RING, 'the global ring must be 2px solid var(--sms-accent)')
  assert.match(block, /outline-offset:\s*2px/, 'the ring must sit outside the control so it is visible')
})

test('every surface the UAT tabbed through has a :focus-visible ring of the same weight and colour', () => {
  for (const [label, path] of Object.entries(SURFACES)) {
    const scss = read(path)
    assert.match(scss, FOCUS_VISIBLE, `${label} (${path}) has no :focus-visible rule`)
    assert.ok(RING.test(scss), `${label} (${path}) must draw a 2px solid var(--sms-accent) ring`)
    // A rule that removes the outline *inside* the focused state would defeat the ring.
    assert.doesNotMatch(scss, /:focus-visible[^{]*\{[^}]*outline:\s*(none|0)/,
      `${label} (${path}) removes the outline in its focused state`)
  }
})

test('the controls the UAT found ring-less are named by their own rule, not left to chance', () => {
  const tabHeader = read('tabby-core/src/components/tabHeader.component.scss')
  assert.match(tabHeader, /button:focus-visible/, '分頁選項 / 關閉分頁 are <button>s inside tab-header')
  const appRoot = read('tabby-core/src/components/appRoot.component.scss')
  assert.match(appRoot, /\.btn-tab-bar[^{]*:focus-visible/, 'New terminal and the toolbar buttons are .btn-tab-bar')
  const settings = read('tabby-settings/src/components/settingsTab.component.scss')
  assert.match(settings, /:focus-visible/, 'Settings owns every input/select/button the operator types into')
})

test('a focus ring is never narrower than 2px and never an invisible colour', () => {
  for (const [label, path] of Object.entries(SURFACES)) {
    const scss = read(path)
    for (const match of scss.matchAll(/outline:\s*(\d+)px\s+solid\s+([^;]+);/g)) {
      const [, width, colour] = match
      assert.ok(Number(width) >= 2, `${label}: a ${width}px ring is thinner than the 2px the UAT measured`)
      assert.doesNotMatch(colour, /transparent|none/i, `${label}: a transparent ring is not a ring`)
    }
  }
})
