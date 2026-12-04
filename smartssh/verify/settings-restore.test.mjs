// contract: v59
// settings-restore.test.mjs — the saved Hermes profile must be VISIBLE after a reopen, not merely loaded.
//
// The defect (card t_4f075727, measured on v1.0.251): after reopening Settings or restarting the app the
// 「Hermes profile」 <select> rendered blank — the model was restored (`profile === 'qaprof-b'`) and
// 「測試連線」 still succeeded, but the option list was empty, so the browser reported `selectedIndex -1`,
// `value ''`, and the operator could not see which profile the app would use.
//
// A model-only assertion cannot see that defect: `profile === 'p1'` was true the whole time it shipped.
// So this suite renders the picker from the SHIPPED template against the SHIPPED component class:
//
//   * the component class is imported from `tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts`
//     after erasing only the Angular decorators (Node erases the types itself), so the code under test is
//     the code that ships — not a copy, and not a re-implementation;
//   * the options are materialised by reading the real `.pug`'s <select> block (the static placeholder plus
//     the `*ngFor` over the component's list field), rendered to HTML, and read back through a <select>
//     model that implements HTMLSelectElement's `value ↔ selectedIndex` rule.
//
// Two mutants prove the harness is not decoration: dropping the `reload()` seeding line must bring the
// blank select back (selectedIndex -1, exactly the shipped symptom), and seeding an invented profile for
// an empty selection must turn the fail-closed case red.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { createRelay } from '../relay/server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const COMPONENT_TS = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts'
const COMPONENT_PUG = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug'

/** The Windows runner checks out CRLF; every assertion here is about tokens, not byte layout. */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const BEARER = 'settings-restore-bearer'
const fixtures = []
after(() => { for (const dir of fixtures) rmSync(dir, { recursive: true, force: true }) })

function tempDir (prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  fixtures.push(dir)
  return dir
}

/* ------------------------------------------------------------------ loading the shipped component */

/**
 * The component as an importable module. Only the Angular decorators are removed (they are not
 * erasable syntax and there is no Angular runtime in a plain `node` run); every line of behaviour —
 * `reload()`, `refreshProfiles()`, `save()` — stays exactly as shipped, and the type annotations are
 * erased by Node itself. The two `smartssh/…` imports are rewritten to absolute file URLs so the temp
 * module resolves the same modules the component ships with.
 */
function erasableSource (source = readRepo(COMPONENT_TS)) {
  let out = source
  out = out.replace(/@Component\(\{[\s\S]*?\}\)\n/, '')
  out = out.replace(/^[ \t]*@HostBinding\([^)]*\).*\n/gm, '')
  out = out.replace(/^import \{[^}]*\} from '@angular\/core'\n/m, '')
  // The component takes ConfigService by constructor injection; the eraser removes the
  // import (a type-only use survives stripping) so the shipped class loads in plain node.
  out = out.replace(/^import \{[^}]*\} from 'tabby-core'\n/m, '')
  const absolutise = (specifier, rel) => {
    out = out.split(`'${specifier}'`).join(`'${pathToFileURL(join(REPO_ROOT, rel)).href}'`)
  }
  absolutise('../../../smartssh/core/hermesConnection.mjs', 'smartssh/core/hermesConnection.mjs')
  absolutise('../../../smartssh/app/hermesSettings.mjs', 'smartssh/app/hermesSettings.mjs')
  // The page model (card t_926df9c8). A specifier the eraser does not rewrite resolves against the
  // temp dir and the import fails — the shipped component must still load here.
  absolutise('../../../smartssh/core/settingsView.mjs', 'smartssh/core/settingsView.mjs')
  // F1: the save path publishes to the shared rewire hub; the temp module must resolve it too.
  absolutise('../../../smartssh/app/relayRewire.mjs', 'smartssh/app/relayRewire.mjs')
  // Agent command path (2026-12-04): the page reads/writes the allowlist through these two
  // modules; a specifier the eraser forgets resolves against the temp dir and the import fails.
  absolutise('../../../smartssh/app/allowlistStore.mjs', 'smartssh/app/allowlistStore.mjs')
  absolutise('../../../smartssh/core/allowlistSettings.mjs', 'smartssh/core/allowlistSettings.mjs')

  // If the erasure ever stops matching, the import below would fail on decorator syntax; make the
  // reason explicit instead of leaving a mysterious SyntaxError.
  assert.doesNotMatch(out, /@(Component|HostBinding)\(/, 'the decorator eraser no longer matches the component')
  assert.doesNotMatch(out, /from '@angular\/core'/, 'the Angular import eraser no longer matches')
  assert.match(out, /export class HermesConnectionSettingsTabComponent/, 'the component class is still exported')
  assert.match(out, /this\.profile = settings\.profile/, 'reload() still restores the model value')
  return out
}

let moduleCounter = 0

/** Import the (optionally mutated) shipped component. Fresh URL per attempt: ESM caches by URL. */
async function loadComponent (source) {
  const dir = tempDir('smartssh-settings-restore-module-')
  const file = join(dir, `hermesTab-${moduleCounter++}.mts`)
  writeFileSync(file, source ?? erasableSource())
  const module = await import(pathToFileURL(file).href)
  return module.HermesConnectionSettingsTabComponent
}

/* ------------------------------------------------------------------ the picker, rendered */

/** HTML-escape the few characters an option value can carry in this template. */
const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

/**
 * Read the <select> out of the real template: its `[(ngModel)]` target, its static options and its
 * `*ngFor` option (loop variable, list field, bound value expression). A template that stops binding
 * the model, or stops rendering an option per list entry, fails here rather than silently weakening
 * every assertion below.
 */
function selectSpec (pugText) {
  const lines = pugText.split('\n')
  const start = lines.findIndex(line => /^\s*select\b/.test(line) && /\[\(ngModel\)\]/.test(line))
  assert.notEqual(start, -1, 'the template no longer has a <select> bound with [(ngModel)]')
  const indent = lines[start].match(/^\s*/)[0].length
  const model = /\[\(ngModel\)\]\s*=\s*'([^']+)'/.exec(lines[start])[1]

  const options = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim().length === 0) continue
    const lineIndent = line.match(/^\s*/)[0].length
    if (lineIndent <= indent) break
    if (!/^\s*option[(\s]/.test(line)) continue

    const open = line.indexOf('(')
    const close = line.indexOf(')', open)
    assert.ok(open !== -1 && close !== -1, `unparseable option line: ${line}`)
    const attrs = line.slice(open + 1, close)
    const text = line.slice(close + 1).trim()
    const ngFor = /\*ngFor\s*=\s*'let\s+(\w+)\s+of\s+(\w+)'/.exec(attrs)
    if (ngFor) {
      const valueExpr = /\[value\]\s*=\s*'([^']+)'/.exec(attrs)
      assert.ok(valueExpr, 'the *ngFor option no longer binds [value]')
      options.push({ kind: 'each', loopVar: ngFor[1], listField: ngFor[2], valueExpr: valueExpr[1], text })
    } else {
      const value = /(?:^|,\s*)value\s*=\s*'([^']*)'/.exec(attrs)
      assert.ok(value, 'a static option no longer sets value=')
      options.push({ kind: 'static', value: value[1], text })
    }
  }
  assert.ok(options.length >= 2, 'the picker must keep its placeholder and one option per profile')
  return { model, options }
}

/**
 * Render the picker for a component instance and read it back the way a browser would.
 *
 * This is a DOM model, not a browser: it materialises the template's options from the live component
 * fields, emits real HTML, parses that HTML back, and implements the one HTMLSelectElement rule that
 * matters here — a single <select> whose bound value matches no <option> reports `selectedIndex -1` and
 * `value ''`. That is precisely the measured symptom (`selectedIndex: -1`, `profile_select_value: ""`).
 */
function renderPicker (component, pugText = readRepo(COMPONENT_PUG)) {
  const spec = selectSpec(pugText)
  const options = []
  for (const option of spec.options) {
    if (option.kind === 'static') {
      options.push({ value: option.value, label: option.text })
      continue
    }
    const list = component[option.listField]
    assert.ok(Array.isArray(list), `${option.listField} is not an array on the component`)
    for (const item of list) {
      const scope = { [option.loopVar]: item }
      const value = option.valueExpr === option.loopVar ? scope[option.loopVar] : option.valueExpr
      const label = option.text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, name) => String(scope[name] ?? ''))
      options.push({ value: String(value), label })
    }
  }
  const html = `<select>${options.map(o => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('')}</select>`

  // Read back from the rendered HTML, so the assertions are about markup and not about the array above.
  const rendered = [...html.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)]
    .map(match => ({ value: match[1], label: match[2] }))
  assert.equal(rendered.length, options.length, 'the rendered HTML lost an option')

  const model = String(component[spec.model] ?? '')
  const selectedIndex = rendered.findIndex(option => option.value === model)
  return {
    html,
    options: rendered,
    model,
    selectedIndex,
    value: selectedIndex === -1 ? '' : rendered[selectedIndex].value,
    find: value => rendered.find(option => option.value === value),
  }
}

/* ------------------------------------------------------------------ settings fixture */

/** Point the component's `readHermesSettings({})` at a scratch config dir for the duration of `fn`. */
async function withConfigDir (dir, fn) {
  const previous = process.env.SMARTSSH_CONFIG_DIR
  process.env.SMARTSSH_CONFIG_DIR = dir
  try {
    return await fn(dir)
  } finally {
    if (previous === undefined) delete process.env.SMARTSSH_CONFIG_DIR
    else process.env.SMARTSSH_CONFIG_DIR = previous
  }
}

function writeSelection (dir, { profile, relayUrl = 'http://127.0.0.1:8787', token = BEARER }) {
  const file = join(dir, 'hermes-connection.json')
  writeFileSync(file, JSON.stringify({ profile, relay_url: relayUrl }, null, 2) + '\n', { mode: 0o600 })
  chmodSync(file, 0o600)
  if (token) {
    const bearerFile = join(dir, 'hermes-relay-token')
    writeFileSync(bearerFile, token, { mode: 0o600 })
    chmodSync(bearerFile, 0o600)
  }
  return dir
}

/** A relay answering `/v1/profiles` from a fixture directory, with the bearer check every route has. */
async function relayWith (t, { profiles = ['project-manager', 'code-guy', 'designer'] } = {}) {
  const root = tempDir('smartssh-settings-restore-root-')
  for (const name of profiles) mkdirSync(join(root, name), { recursive: true })
  const previous = { bearer: process.env.RELAY_TOKEN, dir: process.env.SMARTSSH_HERMES_PROFILES_DIR }
  process.env.RELAY_TOKEN = BEARER
  process.env.SMARTSSH_HERMES_PROFILES_DIR = root
  delete process.env.RELAY_DEV
  const server = createRelay()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => {
    server.close(() => done())
    server.closeAllConnections?.()
    if (previous.bearer === undefined) delete process.env.RELAY_TOKEN
    else process.env.RELAY_TOKEN = previous.bearer
    if (previous.dir === undefined) delete process.env.SMARTSSH_HERMES_PROFILES_DIR
    else process.env.SMARTSSH_HERMES_PROFILES_DIR = previous.dir
  }))
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, root }
}

/* ------------------------------------------------------------------ named assertions (mutant-reused) */

/**
 * The reopen: a saved selection is read into a fresh component (what `ngOnInit()` does when Settings is
 * opened or the app restarts), and the rendered picker must both offer and select it.
 */
async function assertRestoredSelectionIsVisible (Component) {
  const dir = writeSelection(tempDir('smartssh-settings-restore-open-'), { profile: 'p1' })
  return await withConfigDir(dir, async () => {
    const component = new Component()
    component.ngOnInit()
    assert.equal(component.profile, 'p1', 'the model value is restored…')
    const picker = renderPicker(component)
    assert.ok(picker.find('p1'), '…and the saved profile is an <option> in the rendered select')
    assert.equal(picker.selectedIndex, 1, 'the saved profile is the selected option (placeholder is index 0)')
    assert.equal(picker.value, 'p1', 'the select reads back the saved profile, not an empty string')
    return picker
  })
}

function assertEmptySelectionStaysPlaceholderOnly (Component, pugText) {
  const dir = writeSelection(tempDir('smartssh-settings-restore-empty-'), { profile: '', token: '' })
  return withConfigDir(dir, async () => {
    const component = new Component()
    component.ngOnInit()
    assert.equal(component.profile, '')
    assert.deepEqual(component.profiles, [], 'no saved profile means no option to seed — and none invented')
    const picker = renderPicker(component, pugText)
    assert.equal(picker.options.length, 1, 'only the placeholder is rendered')
    assert.equal(picker.options[0].value, '', 'the placeholder keeps its empty value')
    assert.match(picker.options[0].label, /未選擇/, 'the placeholder is the 「未選擇」 option')
    assert.equal(picker.find('').label.startsWith('（未選擇'), true, 'and it is the only empty-valued option')
    assert.equal(picker.selectedIndex, 0, 'the placeholder is selected, exactly as before the fix')
    assert.equal(picker.value, '')
  })
}

/* ================================================================== 1. reopen = visible + selected */

test('reopening Settings: the saved profile is an <option> and it is the selected one', async () => {
  await assertRestoredSelectionIsVisible(await loadComponent())
})

test('reopening Settings does not go to the network (reload() is not refreshProfiles())', async () => {
  const dir = writeSelection(tempDir('smartssh-settings-restore-offline-'), { profile: 'p1' })
  const Component = await loadComponent()
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; throw new Error('reload() must not fetch') }
  try {
    await withConfigDir(dir, async () => {
      const component = new Component()
      component.ngOnInit()
      assert.equal(component.profile, 'p1')
      assert.equal(calls, 0, 'opening the page must not require a reachable relay')
    })
  } finally {
    globalThis.fetch = realFetch
  }
})

/* ================================================================== 2. no saved profile = no option */

test('no saved profile: profiles stays empty and the picker shows only 「未選擇」', async () => {
  await assertEmptySelectionStaysPlaceholderOnly(await loadComponent(), readRepo(COMPONENT_PUG))
})

/* ================================================================== 3. refreshProfiles() unchanged */

test('refreshProfiles(): the relay list still decides, and the select follows the saved profile', async t => {
  const { baseUrl } = await relayWith(t)
  const dir = writeSelection(tempDir('smartssh-settings-restore-relay-'), { profile: 'code-guy', relayUrl: baseUrl })
  await withConfigDir(dir, async () => {
    const Component = await loadComponent()
    const component = new Component()
    component.ngOnInit()
    assert.deepEqual(component.profiles, ['code-guy'], 'before a refresh only the saved option exists')

    await component.refreshProfiles()
    assert.deepEqual(component.profiles, ['code-guy', 'designer', 'project-manager'],
      'the relay answer is the list — sorted, names only, and the seeded option does not linger')
    const picker = renderPicker(component)
    assert.ok(picker.find('code-guy'), 'the saved profile is still offered by the relay list')
    assert.equal(picker.selectedIndex, 1, 'and it is still the selected option')
  })
})

test('the relay no longer reports the saved profile: the saved name stays selectable', async t => {
  // The guard in refreshProfiles(): a saved profile the relay has stopped reporting stays in the list,
  // because silently switching to another profile is exactly what the card forbids.
  const { baseUrl } = await relayWith(t, { profiles: ['designer', 'project-manager'] })
  const dir = writeSelection(tempDir('smartssh-settings-restore-gone-'), { profile: 'qaprof-b', relayUrl: baseUrl })
  await withConfigDir(dir, async () => {
    const Component = await loadComponent()
    const component = new Component()
    component.ngOnInit()
    await component.refreshProfiles()
    assert.deepEqual(component.profiles, ['qaprof-b', 'designer', 'project-manager'],
      'the saved profile is kept in front of the relay list')
    const picker = renderPicker(component)
    assert.equal(picker.selectedIndex, 1, 'and it is still the selected option (index 0 is the placeholder)')
    assert.equal(picker.value, 'qaprof-b')
  })
})

/* ================================================================== 4. mutants */

test('mutant: without the reload() seeding line the reopen renders the blank select again', async () => {
  const source = erasableSource()
  const seeding = /^[ \t]*this\.profiles = settings\.profile \? \[settings\.profile\] : \[\]\n/m
  assert.match(source, seeding, 'the seeding line the card asks for is present in the shipped component')
  const mutant = await loadComponent(source.replace(seeding, ''))
  await assert.rejects(
    () => assertRestoredSelectionIsVisible(mutant),
    /saved profile is an <option>|selected option/,
    'with the seeding line gone the picker is blank again — this suite is red on the shipped defect',
  )
})

test('mutant: inventing a profile when nothing is saved turns the fail-closed case red', async () => {
  const source = erasableSource()
  const seeding = 'this.profiles = settings.profile ? [settings.profile] : []'
  assert.ok(source.includes(seeding), 'the seeding line is present')
  const mutant = await loadComponent(source.replace(seeding, "this.profiles = [settings.profile || 'hermes']"))
  await assert.rejects(
    () => assertEmptySelectionStaysPlaceholderOnly(mutant, readRepo(COMPONENT_PUG)),
    /none invented|only the placeholder/,
    'a build that invents a profile from an empty settings file must be red here',
  )
})

/* ================================================================== 5. no bearer anywhere but 0600 */

test('the scratch bearer never reaches the repository tree', () => {
  for (const rel of [COMPONENT_TS, COMPONENT_PUG, 'smartssh/app/hermesSettings.mjs']) {
    assert.ok(!readRepo(rel).includes(BEARER), `${rel} must not carry a test bearer`)
  }
})
