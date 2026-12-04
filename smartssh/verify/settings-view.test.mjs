// contract: v59
// settings-view.test.mjs — the 「Hermes 連線」 page can only ever tell ONE story about the relay token.
//
// The defect (card t_926df9c8, measured on v1.0.255 on Windows): one screen carried
//   * a warning bar  「尚未設定 relay token：Hermes 連線功能已停用」
//   * a red status   「尚未設定 relay token」
//   * a chip         「失敗 — 尚未設定 relay token」
//   * and, under the token field, a static 「已設定（留空＝保留）」
// Both sentences were "true" of different things — a hint written for the stored-token case and a
// status describing the empty one — and the operator could not tell which described the app.
//
// So this suite proves the fix at three levels, and each level has its own reverse mutant:
//
//   1. the MODEL (`smartssh/core/settingsView.mjs`): one token state drives every token sentence, and
//      `assertTokenConsistency()` refuses a view that carries both claims — including for the stale
//      inputs that produced the defect (code `token_missing` beside a saved token, `ok` beside none);
//   2. the SHIPPED TEMPLATE: no static 「已設定」 / 「尚未設定」 text can exist, and the field description,
//      placeholder and profile hint are read from that model;
//   3. the SHIPPED COMPONENT: the real `HermesConnectionSettingsTabComponent` class (only the Angular
//      decorators erased) is instantiated against a scratch config dir, and the rendered page text is
//      read from its own `view` getter — so the wiring, not a hand-built fixture, is what is asserted.
//
// Mutants (each must turn this file RED): restore the static description in the template; make the
// `unset` label say 「已設定」 in a copy of the model; hide the profile hint unconditionally; delete the
// consistency guard.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { CODES, statusMessage } from '../core/hermesConnection.mjs'
import {
  PROFILE_TOKEN_HINT, TOKEN_LABEL, TOKEN_STATES, assertTokenConsistency, settingsView, tokenStateOf, viewText,
} from '../core/settingsView.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const COMPONENT_TS = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts'
const COMPONENT_PUG = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug'

/** `.replace(/\r\n/g, '\n')` everywhere: the Windows runner checks out CRLF and every assertion here is
 *  about tokens, not byte layout. */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const fixtures = []
after(() => { for (const dir of fixtures) rmSync(dir, { recursive: true, force: true }) })

function tempDir (prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  fixtures.push(dir)
  return dir
}

const CLAIM_SET = '已設定'
const CLAIM_UNSET = '尚未設定'
const claimsBoth = text => text.includes(CLAIM_SET) && text.includes(CLAIM_UNSET)

/* ================================================================== 1. the model */

const realStatus = (code, detail = {}) => ({ code, tone: 'warning', message: statusMessage(code, detail) })

/** Every input combination the shipped page can be in — including the stale ones that caused the bug. */
const VIEW_INPUTS = {
  'nothing stored (the shipped defect)': { hasToken: false, status: realStatus(CODES.token_missing) },
  'token typed, not saved': { hasToken: false, tokenInput: 'pasted-in-this-session', status: realStatus(CODES.token_missing) },
  'token stored and configured': { hasToken: true, configured: true, profile: 'code-guy', status: {} },
  'token stored but the settings file still says none (stale status)': {
    hasToken: true, configured: true, profile: 'code-guy', status: realStatus(CODES.token_missing),
  },
  'no token but a stale success verdict': { hasToken: false, status: { code: CODES.ok, tone: 'success', message: '已連上 relay' } },
  'no token, relay unreachable': { hasToken: false, status: realStatus(CODES.relay_unreachable, { relayUrl: 'http://127.0.0.1:8787', cause: 'ECONNREFUSED' }) },
  'token stored, relay unreachable': {
    hasToken: true, configured: true, profile: 'code-guy',
    status: { code: CODES.relay_unreachable, tone: 'danger', message: statusMessage(CODES.relay_unreachable, { relayUrl: 'http://127.0.0.1:8787' }) },
  },
  'token stored, rejected by the relay': {
    hasToken: true, configured: true, profile: 'code-guy',
    status: { code: CODES.token_invalid, tone: 'danger', message: statusMessage(CODES.token_invalid, { relayUrl: 'http://127.0.0.1:8787' }) },
  },
}

test('one token state, one story: no view carries both 「已設定」 and 「尚未設定」', () => {
  for (const [name, input] of Object.entries(VIEW_INPUTS)) {
    const view = settingsView(input)
    const text = viewText(view).join('\n')
    assert.equal(claimsBoth(text), false, `${name}: the page claims both token states:\n${text}`)
    // …and the claim it does make follows the stored token, not the status code.
    if (view.token.state === TOKEN_STATES.set) {
      assert.ok(text.includes(CLAIM_SET), `${name}: a stored token must read 「已設定」`)
      assert.equal(text.includes(CLAIM_UNSET), false, `${name}: a stored token must never read 「尚未設定」`)
    } else {
      assert.equal(text.includes(CLAIM_SET), false, `${name}: no stored token must never read 「已設定」`)
      assert.ok(text.includes(CLAIM_UNSET) || text.includes('尚未儲存'), `${name}: the field must say what is missing`)
    }
  }
})

test('the token state is derived from what is stored, in exactly three cases', () => {
  assert.equal(tokenStateOf({ hasToken: true, tokenInput: 'typed' }), TOKEN_STATES.set, 'a saved token beats typed input')
  assert.equal(tokenStateOf({ hasToken: true }), TOKEN_STATES.set)
  assert.equal(tokenStateOf({ hasToken: false, tokenInput: 'typed' }), TOKEN_STATES.pending, 'typed but unsaved')
  assert.equal(tokenStateOf({ hasToken: false, tokenInput: '   ' }), TOKEN_STATES.unset, 'whitespace is not a token')
  assert.equal(tokenStateOf({}), TOKEN_STATES.unset)
  assert.deepEqual(Object.values(TOKEN_STATES).sort(), ['pending', 'set', 'unset'], 'the state set is pinned at three')
})

test('a stale status cannot put the old token sentence back on the page', () => {
  // The exact defect input: the status was produced before the token was saved.
  const saved = settingsView({ hasToken: true, configured: true, profile: 'code-guy', status: realStatus(CODES.token_missing) })
  assert.equal(saved.token.label, TOKEN_LABEL[TOKEN_STATES.set])
  assert.equal(saved.verdict.tone, 'success')
  assert.equal(saved.verdict.message.includes(CLAIM_UNSET), false, 'the stale 「尚未設定」 verdict was shown through')
  assert.equal(saved.profile.hintVisible, false, 'the hint still asks for a token that is already stored')
  assert.equal(saved.enabled, true)

  // …and the reverse: a success verdict beside no token is downgraded, never displayed as connected.
  const empty = settingsView({ hasToken: false, status: { code: CODES.ok, tone: 'success', message: '已連上 relay' } })
  assert.equal(empty.verdict.tone, 'warning')
  assert.equal(empty.verdict.code, CODES.token_missing)
  assert.equal(empty.enabled, false)
  assert.equal(claimsBoth(viewText(empty).join('\n')), false)
})

test('the profile hint teaches the order (token → save → reload) and only shows without a token', () => {
  const empty = settingsView({ hasToken: false, status: realStatus(CODES.token_missing) })
  assert.equal(empty.profile.hintVisible, true, 'a disabled picker with no explanation is the defect')
  assert.equal(empty.profile.hint, PROFILE_TOKEN_HINT)
  assert.match(empty.profile.hint, /token/, 'the hint names what is missing')
  assert.match(empty.profile.hint, /儲存/, 'the hint names the save step')
  assert.match(empty.profile.hint, /重新載入清單/, 'the hint names the reload step')
  assert.match(empty.profile.hint, /憑證/, 'the hint points at the group that holds the field')

  const pending = settingsView({ hasToken: false, tokenInput: 'typed' })
  assert.equal(pending.profile.hintVisible, true, 'typed-but-unsaved still cannot load the list')

  const saved = settingsView({ hasToken: true, configured: true, profile: 'code-guy', status: {} })
  assert.equal(saved.profile.hintVisible, false)
  assert.equal(saved.profile.hint, '')
})

test('the consistency guard is live: it throws instead of rendering a contradictory view', () => {
  const contradictory = {
    token: { state: TOKEN_STATES.unset, label: '已設定（留空＝保留）', placeholder: '', clearVisible: false },
    profile: { hint: PROFILE_TOKEN_HINT, hintVisible: true },
    verdict: { code: CODES.token_missing, message: statusMessage(CODES.token_missing), tone: 'warning', label: '提示' },
  }
  assert.throws(() => assertTokenConsistency(contradictory), /已設定.*尚未設定|尚未設定.*已設定/,
    'a view that names both token states must not be constructible')
  assert.throws(() => assertTokenConsistency({ token: { state: 'maybe' } }), /unknown token state/)
  // the shipped model never throws for any real input
  for (const input of Object.values(VIEW_INPUTS)) assertTokenConsistency(settingsView(input))
})

/* ================================================================== 2. the shipped template */

/** Strip everything Angular evaluates: comments, `{{…}}`, `[bound]='…'`, `(event)='…'`, `*ngIf='…'`. */
function staticText (pugText) {
  return pugText
    .split('\n')
    .filter(line => !/^\s*\/\/-/.test(line))
    .map(line => line
      .replace(/\{\{[\s\S]*?\}\}/g, ' ')
      .replace(/\[[^\]]*\]\s*=\s*'[^']*'/g, ' ')
      .replace(/\([^)]*\)\s*=\s*'[^']*'/g, ' ')
      .replace(/\*[\w.-]+\s*=\s*'[^']*'/g, ' '))
    .join('\n')
}

function assertNoStaticTokenClaim (pugText) {
  const text = staticText(pugText)
  assert.equal(text.includes(CLAIM_SET), false,
    'the template hard-codes 「已設定」 as static text — it will show for an empty token file too')
  assert.equal(text.includes(CLAIM_UNSET), false,
    'the template hard-codes 「尚未設定」 as static text — the wording belongs to the model')
}

const tokenFieldLine = pugText => {
  const lines = pugText.split('\n')
  const index = lines.findIndex(line => /^\s*\.description\s/.test(line) && /tokenLabel|token\.label|已設定/.test(line))
  assert.notEqual(index, -1, 'the token field has no description line at all')
  return lines[index].trim()
}

const placeholderLine = pugText => {
  // Scope to the token field: the relay-URL field carries the other [placeholder] on this page.
  const lines = pugText.split('\n')
  const title = lines.findIndex(line => /^\s*\.title relay token/.test(line))
  assert.notEqual(title, -1, 'the token field lost its title line')
  const match = /\[placeholder\]\s*=\s*'([^']+)'/.exec(lines.slice(title).join('\n'))
  assert.ok(match, 'the password field no longer binds [placeholder]')
  return match[1]
}

const hintLine = pugText => {
  const match = /^\s*p\.[\w.-]*token[\w.-]*\(([^)]*)\)\s*(.*)$/m.exec(pugText)
  assert.ok(match, 'the profile section has no token hint element')
  return { attrs: match[1], text: match[2].trim() }
}

test('the shipped template carries no static token claim and reads the sentences from the model', () => {
  const pug = readRepo(COMPONENT_PUG)
  assertNoStaticTokenClaim(pug)

  assert.match(tokenFieldLine(pug), /\{\{\s*view\.token\.label\s*\}\}/,
    'the field description is not the model\'s label')
  assert.equal(placeholderLine(pug), 'view.token.placeholder', 'the placeholder is not the model\'s')

  const hint = hintLine(pug)
  assert.match(hint.attrs, /view\.profile\.hintVisible/, 'the profile hint is not gated on the token state')
  assert.match(hint.text, /\{\{\s*view\.profile\.hint\s*\}\}/, 'the profile hint does not render the model sentence')

  // The two sentences that used to be printed unconditionally, in whatever order.
  assert.doesNotMatch(pug, /^\s*\.description\s+已設定/m, 'the static 「已設定（留空＝保留）」 description is back')
  // No copy of the wording lives in the template: the model owns it.
  assert.equal(pug.includes(TOKEN_LABEL[TOKEN_STATES.set]), false, 'the template duplicated the saved-token wording')
})

/* ================================================================== 3. the shipped component */

/**
 * The component as an importable module: only the Angular decorators are removed (Node erases the
 * types itself) and the three `smartssh/…` imports are rewritten to absolute file URLs. Every line of
 * behaviour — `reload()`, the `view` getter, `save()` — stays exactly as shipped.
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
  absolutise('../../../smartssh/core/settingsView.mjs', 'smartssh/core/settingsView.mjs')
  // F1: the save path publishes to the shared rewire hub; the temp module must resolve it too.
  absolutise('../../../smartssh/app/relayRewire.mjs', 'smartssh/app/relayRewire.mjs')
  // Agent command path (2026-12-04): the page reads/writes the allowlist through these two
  // modules; a specifier the eraser forgets resolves against the temp dir and the import fails.
  absolutise('../../../smartssh/app/allowlistStore.mjs', 'smartssh/app/allowlistStore.mjs')
  absolutise('../../../smartssh/core/allowlistSettings.mjs', 'smartssh/core/allowlistSettings.mjs')
  assert.doesNotMatch(out, /@(Component|HostBinding)\(/, 'the decorator eraser no longer matches the component')
  assert.match(out, /get view \(\)/, 'the component no longer exposes the page model as a getter')
  return out
}

let moduleCounter = 0
async function loadComponent (source) {
  const dir = tempDir('smartssh-settings-view-module-')
  const file = join(dir, `hermesTab-${moduleCounter++}.mts`)
  writeFileSync(file, source ?? erasableSource())
  const module = await import(pathToFileURL(file).href)
  return module.HermesConnectionSettingsTabComponent
}

/** Point `readHermesSettings({})` at a scratch config dir for the duration of `fn`. */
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

function writeSelection (dir, { profile, relayUrl = 'http://127.0.0.1:8787', token }) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'hermes-connection.json')
  writeFileSync(file, JSON.stringify({ profile, relay_url: relayUrl }, null, 2) + '\n', { mode: 0o600 })
  if (token) writeFileSync(join(dir, 'hermes-relay-token'), token, { mode: 0o600 })
  return dir
}

/**
 * Resolve one template expression against the live component — `view.token.label`, `status.message…`,
 * `view.verdict.tone === 'success'`. The component's own fields are the scope, so a typo in the
 * template (`view.token.lable`) throws here instead of rendering an empty line in the app.
 */
function evaluate (expression, component) {
  // eslint-disable-next-line no-new-func
  const fn = new Function('c', `with (c) { return (${expression}) }`)
  return fn(component)
}

/** The page text a human would read: static text plus every interpolation and bound attribute. */
function renderedText (component, pugText = readRepo(COMPONENT_PUG)) {
  const chunks = [staticText(pugText)]
  for (const match of pugText.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    let value
    try {
      value = evaluate(match[1], component)
    } catch (error) {
      // A template-local name (`{{name}}` inside *ngFor) is not a component field; everything else is
      // a real wiring error and must not be swallowed.
      if (error instanceof ReferenceError) continue
      throw error
    }
    if (value !== undefined && value !== null) chunks.push(String(value))
  }
  for (const match of pugText.matchAll(/\[[^\]]*\]\s*=\s*'([^']*)'/g)) {
    const raw = match[1]
    if (!/^(view|status|profiles|profile|DEFAULT_RELAY_URL)\b/.test(raw)) continue
    const value = evaluate(raw, component)
    if (value !== undefined && value !== null) chunks.push(String(value))
  }
  return chunks.join('\n')
}

test('the shipped component renders exactly one token story, per stored state', async () => {
  const Component = await loadComponent()
  const pug = readRepo(COMPONENT_PUG)

  // (a) no token: the defect state.
  const emptyDir = writeSelection(tempDir('smartssh-settings-view-empty-'), { profile: 'code-guy' })
  await withConfigDir(emptyDir, async () => {
    const component = new Component()
    component.ngOnInit()
    assert.equal(component.hasToken, false)
    const text = renderedText(component, pug)
    assert.equal(claimsBoth(text), false, `the page contradicts itself on an empty token file:\n${text}`)
    assert.equal(text.includes(CLAIM_SET), false, '「已設定」 still reaches the page with no token stored')
    assert.match(text, /尚未設定/, 'the page does not say the token is missing')
    assert.ok(text.includes(PROFILE_TOKEN_HINT), 'the profile hint is not rendered')
    assert.equal(evaluate(tokenFieldLine(pug).match(/\{\{(.*)\}\}/)[1], component), TOKEN_LABEL[TOKEN_STATES.unset],
      'the field description is not the empty-token sentence')
  })

  // (b) a stored token: the same page must flip, with no reload trickery.
  const savedDir = writeSelection(tempDir('smartssh-settings-view-saved-'), { profile: 'code-guy', token: 'view-test-token' })
  await withConfigDir(savedDir, async () => {
    const component = new Component()
    component.ngOnInit()
    assert.equal(component.hasToken, true)
    const text = renderedText(component, pug)
    assert.equal(claimsBoth(text), false, `the page contradicts itself with a stored token:\n${text}`)
    assert.equal(text.includes(CLAIM_UNSET), false, '「尚未設定」 still reaches the page with a stored token')
    assert.ok(text.includes(TOKEN_LABEL[TOKEN_STATES.set]), 'the stored-token wording is not rendered')
    assert.equal(text.includes(PROFILE_TOKEN_HINT), false, 'the hint still asks for a token that is stored')
    assert.doesNotMatch(text, /view-test-token/, 'the page rendered the token itself')
  })

  // (c) typing a token flips the label before 儲存 — the state the operator is in when they paste it.
  await withConfigDir(emptyDir, async () => {
    const component = new Component()
    component.ngOnInit()
    component.tokenInput = 'typed-but-not-saved'
    const view = component.view
    assert.equal(view.token.state, TOKEN_STATES.pending)
    assert.match(view.token.label, /尚未儲存/)
    assert.equal(claimsBoth(viewText(view).join('\n')), false)
  })
})

test('every view.* path the template binds exists on the model', () => {
  const pug = readRepo(COMPONENT_PUG)
  const paths = new Set([...pug.matchAll(/\bview\.[\w.]+/g)].map(match => match[0]))
  assert.ok(paths.size >= 6, `the template binds almost none of the model: ${[...paths].join(', ')}`)
  for (const input of Object.values(VIEW_INPUTS)) {
    const view = settingsView(input)
    for (const path of paths) {
      const value = path.split('.').slice(1).reduce((node, key) => (node == null ? undefined : node[key]), view)
      assert.notEqual(value, undefined, `${path} is bound by the template but missing on the model`)
    }
  }
})

/* ================================================================== 4. mutants */

/** A copy of `smartssh/core` + `smartssh/hermes` so a mutated module imports its own relatives. */
function copyModuleTree () {
  const root = tempDir('smartssh-settings-view-mutant-')
  for (const dir of ['core', 'app', 'hermes']) {
    cpSync(join(REPO_ROOT, 'smartssh', dir), join(root, dir), { recursive: true })
  }
  return root
}

const scrub = text => text.replace(/\r\n/g, '\n')

function mutate (file, from, to) {
  const original = scrub(readFileSync(file, 'utf8'))
  assert.ok(original.includes(from), `mutant anchor not found in ${file}: ${from}`)
  const mutated = original.replace(from, to)
  assert.notEqual(mutated, original, 'the mutation must change the source')
  writeFileSync(file, mutated)
  return mutated
}

let mutantCounter = 0
const freshImport = async file => import(`${pathToFileURL(file).href}?mutant=${mutantCounter++}`)

test('mutant: a static 「已設定（留空＝保留）」 description in the template turns the suite red', () => {
  const mutated = readRepo(COMPONENT_PUG).replace('.description {{view.token.label}}', '.description 已設定（留空＝保留）')
  assert.notEqual(mutated, readRepo(COMPONENT_PUG), 'the mutation must change the template')
  assert.throws(() => assertNoStaticTokenClaim(mutated), /hard-codes 「已設定」/)
  assert.throws(() => assert.doesNotMatch(mutated, /^\s*\.description\s+已設定/m))
})

test('mutant: an `unset` label that says 「已設定」 turns the suite red', async () => {
  const root = copyModuleTree()
  const modelFile = join(root, 'core', 'settingsView.mjs')
  mutate(modelFile, "[TOKEN_STATES.unset]: '尚未設定 — 貼上 relay token 後按「儲存」',",
    "[TOKEN_STATES.unset]: '已設定（留空＝保留）',")
  const model = await freshImport(modelFile)
  assert.throws(() => model.settingsView({ hasToken: false, status: realStatus(CODES.token_missing) }),
    /must not render 「已設定」|claims both/, 'the model accepted 「已設定」 with no token stored')
})

test('mutant: hiding the profile hint unconditionally turns the suite red', async () => {
  const root = copyModuleTree()
  const modelFile = join(root, 'core', 'settingsView.mjs')
  mutate(modelFile, 'hintVisible: !tokenSet,', 'hintVisible: false,')
  const model = await freshImport(modelFile)
  assert.throws(() => assert.equal(model.settingsView({ hasToken: false }).profile.hintVisible, true))
})

test('mutant: deleting the consistency guard turns the suite red', async () => {
  const root = copyModuleTree()
  const modelFile = join(root, 'core', 'settingsView.mjs')
  const mutated = mutate(modelFile, `  if (claimsSet && claimsUnset) {
    throw new Error('settingsView: the page claims both 「已設定」 and 「尚未設定」 for the relay token')
  }
`, '')
  const model = await freshImport(modelFile)
  const contradictory = {
    token: { state: 'set', label: '已設定（留空＝保留）' },
    verdict: { message: '尚未設定 relay token' },
  }
  // The guard is the only thing standing between this object and a screen, so removing it must show.
  assert.doesNotThrow(() => model.assertTokenConsistency(contradictory), 'the mutant guard still threw — the anchor missed')
  assert.throws(() => assertTokenConsistency(contradictory))
  assert.ok(mutated.length < readRepo('smartssh/core/settingsView.mjs').length)
})
