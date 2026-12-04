// contract: v61
// settings-hermes-groups.test.mjs — Settings must OPEN on the Hermes connection screen, and that
// screen must carry three named groups, a relay URL that a screenshot can read, and a verdict chip
// whose three states are real classes with real backgrounds.
//
// The regression this pins (card t_cf5068f7, found on VM 210 with the run-124 exe): the Settings in
// the MobaXterm workbench opened on the generic Application pane, so the only captured frame showed
// 「Smart SSHα / Application settings / Accessibility」 and no relay URL at all. The Hermes pane was
// still mounted — a nav click reached it — so the defect was the mount point plus a relay URL that
// lived only inside an <input> (invisible to a screenshot) and a chip that was green only as a
// border (`backgroundColor: rgba(0,0,0,0)`).
//
// Every assertion is a pure function over source text so the mutants below drive the same code the
// live checks use. Removing the `Relay 位址` group or the chip must turn this file red.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

const FILES = {
  pug: 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug',
  scss: 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.scss',
  component: 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts',
  terminalSettings: 'tabby-terminal/src/settings.ts',
  settingsTab: 'tabby-settings/src/components/settingsTab.component.ts',
  settingsApi: 'tabby-settings/src/api.ts',
  theme: 'app/src/smartssh-theme.scss',
}

/** Windows CI checks out CRLF; every assertion is about tokens, not byte layout. */
const read = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

/** The four group titles the product spec fixes, in the order the page renders them. */
export const GROUP_TITLES = ['Relay 位址', 'Profile', '憑證', '允許的目標']

/** The three chip states the acceptance reads off the DOM. */
export const CHIP_STATES = ['chip-idle', 'chip-success', 'chip-error']

/**
 * Split the settings template into its `.settings-group` blocks and read each block's title.
 * The actions row (`     .form-line.settings-actions`) ends the grouped region.
 */
export function settingsSections (pug) {
  const out = []
  let current = null
  const flush = () => {
    if (!current) return
    const line = current.lines.find(l => /h4\.group-title/.test(l)) || ''
    const title = (line.trim().match(/^h4\.group-title\S*\s+(.+)$/) || [])[1] || ''
    out.push({ title: title.trim(), text: current.lines.join('\n') })
    current = null
  }
  for (const line of pug.split('\n')) {
    if (/^ {4}section\.settings-group/.test(line)) {
      flush()
      current = { lines: [] }
      continue
    }
    if (!current) continue
    if (/^ {4}\.form-line\.settings-actions/.test(line) || /^\S/.test(line)) {
      flush()
      continue
    }
    current.lines.push(line)
  }
  flush()
  return out
}

/**
 * The four groups exist, in order, and each does what its name promises:
     *   - Relay 位址 : an input bound to `relayUrl` AND a text node that prints the same value;
     *   - Profile    : the three-state picker (its hints come from the page model);
     *   - 憑證       : a masked token field and the 「測試連線」 button;
     *   - 允許的目標  : the operator's allowlist (agent command path, 2026-12-04), one target per line,
     *                  read-only while SMARTSSH_ALLOWED_TARGETS locks it;
     * plus the verdict chip's three named states with real background colours.
     */
export function assertSettingsHermesGroups ({ pug, scss, component, theme }) {
  const sections = settingsSections(pug)
  assert.equal(sections.length, 4, `expected four settings groups, found ${sections.length}`)
  assert.deepEqual(sections.map(s => s.title), GROUP_TITLES, 'the four group titles are not the pinned ones')

  // --- Relay 位址 -------------------------------------------------------------
  const relay = sections[0].text
  assert.match(relay, /input\.form-control\(/, 'the relay group has no input')
  assert.match(relay, /\[\(ngModel\)\]='relayUrl'/, 'the relay input is not bound to relayUrl')
  assert.match(relay, /code\.relay-url-text/, 'the relay URL is not also printed as text (input value only)')
  assert.match(relay, /\[attr\.data-relay-url\]='relayUrl'/, 'the relay text node carries no machine-readable url')
  assert.match(relay, /\{\{[^}]*\brelayUrl\b[^}]*\}\}/, 'the relay text node does not render relayUrl')

  // The value the template prints has to be the one the component holds, seeded with the default.
  assert.match(component, /relayUrl\s*=\s*DEFAULT_RELAY_URL/, 'the component does not seed relayUrl with DEFAULT_RELAY_URL')
  assert.match(component, /DEFAULT_RELAY_URL[\s\S]{0,80}from '\.\.\/\.\.\/\.\.\/smartssh\/core\/hermesConnection\.mjs'/,
    'the relay default does not come from hermesConnection.mjs')

  // --- Profile ----------------------------------------------------------------
  const profile = sections[1].text
  assert.match(profile, /select\.form-control/, 'the profile group has no picker')
  assert.match(profile, /view\.profile\.hint/, 'the profile group does not read its hint from the page model')

  // --- 憑證 -------------------------------------------------------------------
  const token = sections[2].text
  assert.match(token, /type='password'/, 'the token input is not masked (type=password)')
  assert.match(token, /aria-label='Relay token/, 'the token input has no accessible label')
  assert.match(pug, /\(click\)='test\(\)'/, 'there is no test-connection action')
  assert.match(pug, /測試連線/, 'the test-connection button has no label')

  // --- 允許的目標 (agent command path, 2026-12-04) -------------------------------
  // The only place the operator configures the list; the environment variable is an optional lock.
  const allowlist = sections[3].text
  assert.match(allowlist, /textarea\.form-control\.allowlist-input/, 'the allowlist group has no editor')
  assert.match(allowlist, /\[\(ngModel\)\]='allowlistText'/, 'the editor is not bound to allowlistText')
  assert.match(allowlist, /\[readOnly\]='allowlist\.locked'/, 'the environment lock does not make it read-only')
  assert.match(allowlist, /data-allowlist-locked='true'/, 'the lock is not stated on the page')
  assert.match(allowlist, /data-allowlist-empty='true'/, 'an empty list is not stated on the page')
  assert.match(allowlist, /\{\{allowlist\.emptyWarning\}\}/, 'the empty-list warning is not rendered')
  assert.match(allowlist, /\{\{allowlist\.invalidMessage\}\}/, 'an invalid line is not reported')
  assert.match(allowlist, /data-allowlist-line\]/, 'a per-line verdict is not rendered')
  assert.match(component, /persistAllowlist\(\{ config: this\.config, text: this\.allowlistText \}\)/,
    'the page does not save the allowlist to the app config')
  assert.match(component, /get allowlist \(\): ReturnType<typeof allowlistView>/, 'the page model is not derived on read')

  // --- verdict chip -----------------------------------------------------------
  for (const state of CHIP_STATES) {
    assert.match(pug, new RegExp(`class\\.${state}`), `the chip template has no ${state} state`)
    assert.match(scss, new RegExp(`\\.${state}\\b`), `the chip stylesheet has no .${state} rule`)
  }
  assert.match(scss, /&\.chip-success\s*\{[^}]*background-color:\s*var\(--sms-success\)/,
    'the success chip is not filled with --sms-success (a border alone is transparent to a screenshot probe)')
  assert.match(scss, /&\.chip-error,[^}]*&\.chip-danger\s*\{[^}]*background-color:\s*var\(--sms-danger\)/,
    'the error chip is not filled with --sms-danger')
  // The acceptance quotes rgb(34,197,94); that is exactly the success token.
  assert.match(theme, /--sms-success:\s*#22c55e\b/i, '--sms-success is not #22c55e (rgb(34, 197, 94))')
  assert.match(theme, /--sms-danger:\s*#ef4444\b/i, '--sms-danger is not #ef4444')

  // The verdict wording is still the page model's, never a static sentence.
  assert.match(pug, /data-hermes-status/, 'the verdict code is no longer rendered')
  assert.match(pug, /view\.verdict\.label/, 'the verdict chip lost its model label')
}

/**
 * The mount point: an unqualified 「設定」 (toolbar ⚙ / Ctrl+,) must land on the Hermes pane.
 * Without this the page is intact but invisible, which is exactly how run 124 failed.
 */
export function assertSettingsDefaultsToHermes ({ terminalSettings, settingsTab, settingsApi }) {
  assert.match(settingsApi, /defaultActive = false/, 'SettingsTabProvider has no defaultActive flag')
  const at = terminalSettings.indexOf('class HermesConnectionSettingsTabProvider')
  assert.ok(at >= 0, 'HermesConnectionSettingsTabProvider is gone')
  const body = terminalSettings.slice(at, at + 800)
  assert.match(body, /defaultActive = true/, 'the Hermes provider does not claim the default pane')
  assert.match(settingsTab, /settingsProviders\.find\(x => x\.defaultActive\)/, 'Settings ignores defaultActive')
  assert.match(settingsTab, /this\.activeTab\s*=\s*defaultProvider\?\.id\s*\?\?\s*'application'/,
    'Settings does not fall back to the default provider (and to Application when none claims it)')
}

/* ================================================================================ live checks */

const sources = {
  pug: read(FILES.pug),
  scss: read(FILES.scss),
  component: read(FILES.component),
  theme: read(FILES.theme),
}

test('Settings → Hermes 連線 carries the three groups, a readable relay URL and a three-state chip', () => {
  assert.doesNotThrow(() => assertSettingsHermesGroups(sources))
})

test('an unqualified 設定 opens on the Hermes pane, not on Application', () => {
  assert.doesNotThrow(() => assertSettingsDefaultsToHermes({
    terminalSettings: read(FILES.terminalSettings),
    settingsTab: read(FILES.settingsTab),
    settingsApi: read(FILES.settingsApi),
  }))
})

test('the relay URL text is the same binding the input edits (no second source of truth)', () => {
  const sections = settingsSections(sources.pug)
  const relay = sections[0].text
  const inputBinding = (relay.match(/\[\(ngModel\)\]='([^']+)'/) || [])[1]
  const textBinding = (relay.match(/code\.relay-url-text\(\[attr\.data-relay-url\]='([^']+)'/) || [])[1]
  assert.equal(textBinding, inputBinding, 'the printed relay URL and the input read different fields')
  assert.equal(inputBinding, 'relayUrl')
})

/* ================================================================================ mutants */

test('mutant: deleting the 「Relay 位址」 group turns this check red', () => {
  const mutant = sources.pug.replace(
    / {4}section\.settings-group\(aria-labelledby='hermes-group-relay'\)[\s\S]*?(?= {4}section\.settings-group)/,
    '',
  )
  assert.notEqual(mutant, sources.pug, 'the mutant must actually remove the group')
  assert.throws(() => assertSettingsHermesGroups({ ...sources, pug: mutant }), /four settings groups/,
    'a Settings page without the Relay 位址 group must fail here')
})

test('mutant: deleting the verdict chip turns this check red', () => {
  const mutant = sources.pug.replace(/\n\s*span\.chip\([\s\S]*?\) \{\{view\.verdict\.label\}\}/, '')
  assert.notEqual(mutant, sources.pug, 'the mutant must actually remove the chip')
  assert.throws(() => assertSettingsHermesGroups({ ...sources, pug: mutant }), /chip/,
    'a Settings page without the verdict chip must fail here')
})

test('mutant: dropping the relay text node (input value only) turns this check red', () => {
  const mutant = sources.pug.replace(/\n\s*code\.relay-url-text[^\n]*/, '')
  assert.notEqual(mutant, sources.pug)
  assert.throws(() => assertSettingsHermesGroups({ ...sources, pug: mutant }), /printed as text/)
})

test('mutant: an unfilled success chip (border only) turns this check red', () => {
  const mutant = sources.scss.replace(/(\.chip-success\s*\{[^}]*?)background-color:\s*var\(--sms-success\);/, '$1')
  assert.notEqual(mutant, sources.scss)
  assert.throws(() => assertSettingsHermesGroups({ ...sources, scss: mutant }), /not filled with --sms-success/)
})

test('mutant: a provider that stops claiming the default pane turns this check red', () => {
  const mutant = read(FILES.terminalSettings).replace('defaultActive = true', 'defaultActive = false')
  assert.notEqual(mutant, read(FILES.terminalSettings))
  assert.throws(() => assertSettingsDefaultsToHermes({
    terminalSettings: mutant,
    settingsTab: read(FILES.settingsTab),
    settingsApi: read(FILES.settingsApi),
  }), /does not claim the default pane/)
})
