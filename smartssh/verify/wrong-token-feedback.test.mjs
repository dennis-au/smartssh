// contract: v62
// wrong-token-feedback.test.mjs — a rejected token must be visible, and never green.
//
// S5 (full 25-check UAT of v1.0.261, 2026-12-07): with a wrong token in Settings → 測試連線, the app
// reported a prerequisite hint at first, then reached HTTP 401 — and the page showed nothing about
// the auth failure. Worse, the settings model *rewrote* the 401 into a success sentence
// (「已設定 relay token：按「測試連線」確認…」, green 成功 chip) because the verdict reconciliation
// treated `token_invalid` as a stale statement about whether a token exists. A refusal is a fact
// from the relay; it may never be upgraded to a success.
//
// What is pinned here:
//   1. `testConnection()` on a 401 answers `token_invalid` with a message that names the fix
//      (drive the real function with a stubbed fetch — no relay needed, no credential);
//   2. the settings model renders that verdict as `danger` with the HTTP 401 sentence, and the page
//      carries no success chip and no 「已設定 relay token」 claim;
//   3. the shipped component's own `test()` produces exactly that state (loaded from the real .ts,
//      with only the Angular decorators removed);
//   4. the shipped template renders the failure text — it is bound to the model, so the sentence
//      reaches the screen instead of only reaching a variable;
//   5. an unreachable relay and a missing token keep their own sentences (the fix must not turn
//      every status into an auth error).
//
// Mutants (each must redden):
//   * restore the v1.0.261 rewrite (`token_invalid` back in TOKEN_STATE_CODES) → (2);
//   * make the component report `tone: 'success'` regardless of the result → (3);
//   * drop the verdict block from the template → (4).

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { CODES, statusMessage, testConnection } from '../core/hermesConnection.mjs'
import { settingsView, TOKEN_STATES, viewText } from '../core/settingsView.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const COMPONENT_TS = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts'
const COMPONENT_PUG = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug'
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const scratch = []
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }) })

const RELAY_URL = 'http://127.0.0.1:8787'
const FAKE_TOKEN = 'not-the-relay-token'
const WRONG_TOKEN_MESSAGE = statusMessage(CODES.token_invalid, { relayUrl: RELAY_URL })

/** A fetch that answers like the relay does for a bad bearer token. */
function fetch401 (seen = []) {
  return async (url, init) => {
    seen.push({ url: String(url), authorization: init?.headers?.authorization })
    return { status: 401, ok: false, json: async () => ({ error: 'token_invalid' }) }
  }
}

/* ======================================================= 1. the core refusal */

test('a 401 from the relay is `token_invalid`, and the sentence names the fix', async () => {
  const seen = []
  const result = await testConnection({
    profile: 'code-guy', relayUrl: RELAY_URL, token: FAKE_TOKEN, fetchImpl: fetch401(seen),
  })
  assert.equal(result.ok, false, 'a rejected token is not a successful connection')
  assert.equal(result.attempted, true, 'the probe really went to the relay')
  assert.equal(result.code, CODES.token_invalid)
  assert.equal(result.status, 401)
  assert.match(result.message, /401/, 'the operator is told what the relay answered')
  assert.match(result.message, /token/, 'and which credential to fix')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].authorization, `Bearer ${FAKE_TOKEN}`, 'the fake token travels in the header only')
})

/* ================================================= 2. the settings model */

test('a rejected token renders as a failure — never as a green success', () => {
  const view = settingsView({
    hasToken: true, configured: true, profile: 'code-guy',
    status: { code: CODES.token_invalid, tone: 'danger', message: WRONG_TOKEN_MESSAGE },
  })
  assert.equal(view.token.state, TOKEN_STATES.set, 'the (wrong) token is what is stored')
  assert.equal(view.verdict.tone, 'danger', `the 401 must stay a failure: ${JSON.stringify(view.verdict)}`)
  assert.equal(view.verdict.label, '失敗')
  assert.equal(view.verdict.code, CODES.token_invalid, 'the code the acceptance probe reads')
  assert.equal(view.verdict.message, WRONG_TOKEN_MESSAGE, 'the relay sentence is not paraphrased into success')
  assert.match(view.verdict.message, /401/)
  const text = viewText(view).join('\n')
  assert.equal(text.includes('按「測試連線」確認 relay 接受這個 token'), false,
    `the 401 was rewritten into the green 「已設定」 sentence:\n${text}`)
  assert.equal(/已連上 relay/.test(text), false, 'a refusal must not claim a connection')
})

test('the same 401 while the token is only typed (not saved) is still a visible failure', () => {
  const view = settingsView({
    hasToken: false, tokenInput: FAKE_TOKEN,
    status: { code: CODES.token_invalid, tone: 'danger', message: WRONG_TOKEN_MESSAGE },
  })
  assert.equal(view.token.state, TOKEN_STATES.pending)
  assert.equal(view.verdict.tone, 'danger', 'the operator sees the auth failure before pressing 儲存')
  assert.match(view.verdict.message, /401/)
})

test('other failures keep their own sentence (the fix is not "everything is an auth error")', () => {
  const unreachable = settingsView({
    hasToken: true, configured: true, profile: 'code-guy',
    status: {
      code: CODES.relay_unreachable, tone: 'danger',
      message: statusMessage(CODES.relay_unreachable, { relayUrl: RELAY_URL, cause: 'ECONNREFUSED' }),
    },
  })
  assert.equal(unreachable.verdict.tone, 'danger')
  assert.match(unreachable.verdict.message, /ECONNREFUSED/)

  const missing = settingsView({ hasToken: false, status: { code: CODES.token_missing, tone: 'warning', message: statusMessage(CODES.token_missing) } })
  assert.equal(missing.verdict.tone, 'warning', 'a missing token is still a warning, not a relay refusal')
  assert.match(missing.verdict.message, /尚未設定/)
})

/* ==================================================== 3. the shipped component */

/** The component minus its Angular decorators; every other line ships as-is. */
function erasableSource (source = readRepo(COMPONENT_TS)) {
  let out = source
  out = out.replace(/@Component\(\{[\s\S]*?\}\)\n/, '')
  out = out.replace(/^[ \t]*@HostBinding\([^)]*\).*\n/gm, '')
  out = out.replace(/^import \{ Component, HostBinding, OnDestroy, OnInit \} from '@angular\/core'\n/m, '')
  out = out.replace(/^import \{ ConfigService \} from 'tabby-core'\n/m, '')
  const absolutise = (specifier, rel) => {
    out = out.split(`'${specifier}'`).join(`'${pathToFileURL(join(REPO_ROOT, rel)).href}'`)
  }
  absolutise('../../../smartssh/core/hermesConnection.mjs', 'smartssh/core/hermesConnection.mjs')
  absolutise('../../../smartssh/app/hermesSettings.mjs', 'smartssh/app/hermesSettings.mjs')
  absolutise('../../../smartssh/app/relayRewire.mjs', 'smartssh/app/relayRewire.mjs')
  absolutise('../../../smartssh/app/allowlistStore.mjs', 'smartssh/app/allowlistStore.mjs')
  absolutise('../../../smartssh/core/allowlistSettings.mjs', 'smartssh/core/allowlistSettings.mjs')
  absolutise('../../../smartssh/core/settingsView.mjs', 'smartssh/core/settingsView.mjs')
  assert.doesNotMatch(out, /@(Component|HostBinding)\(/, 'the decorator eraser no longer matches the component')
  assert.doesNotMatch(out, /from '@angular\/core'|from 'tabby-core'/, 'an unrewritten framework import would fail to load')
  return out
}

let counter = 0
async function loadComponent (source) {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-wrong-token-component-'))
  scratch.push(dir)
  const file = join(dir, `hermesTab-${counter++}.mts`)
  writeFileSync(file, source ?? erasableSource())
  const module = await import(pathToFileURL(file).href)
  return module.HermesConnectionSettingsTabComponent
}

/** A ConfigService stand-in: an in-memory store with `load()`/`save()` like the real one. */
function fakeConfig (initial = {}) {
  let data = structuredClone(initial)
  return {
    store: {
      load: () => structuredClone(data),
      save: async next => { data = structuredClone(next) },
    },
    ready: Promise.resolve(),
  }
}

/** Write the connection selection the way the shipped settings module reads it. */
function withSelection (dir, { profile = 'code-guy', relayUrl = RELAY_URL, token } = {}) {
  const write = (name, body, mode = 0o600) => writeFileSync(join(dir, name), body, { mode })
  write('hermes-connection.json', JSON.stringify({ profile, relay_url: relayUrl }, null, 2) + '\n')
  if (token !== undefined) write('hermes-relay-token', token)
  return dir
}

async function withConfigDir (dir, fn) {
  const previous = process.env.SMARTSSH_CONFIG_DIR
  process.env.SMARTSSH_CONFIG_DIR = dir
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.SMARTSSH_CONFIG_DIR
    else process.env.SMARTSSH_CONFIG_DIR = previous
  }
}

/** The page text a human reads: static template text plus every `{{…}}` and bound attribute. */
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

function evaluate (expression, component) {
  // eslint-disable-next-line no-new-func
  const fn = new Function('c', `with (c) { return (${expression}) }`)
  return fn(component)
}

function renderedText (component, pugText = readRepo(COMPONENT_PUG)) {
  const chunks = [staticText(pugText)]
  for (const match of pugText.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    let value
    try {
      value = evaluate(match[1], component)
    } catch (error) {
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

test('the shipped component turns a 401 into a visible, red failure', async () => {
  const Component = await loadComponent()
  const dir = withSelection(mkdtempSync(join(tmpdir(), 'smartssh-wrong-token-saved-')), { token: FAKE_TOKEN })
  scratch.push(dir)
  await withConfigDir(dir, async () => {
    const component = new Component()
    component.config = fakeConfig({})
    component.ngOnInit()
    assert.equal(component.hasToken, true, 'the wrong token is stored, so the probe can use it')

    const originalFetch = globalThis.fetch
    const seen = []
    globalThis.fetch = fetch401(seen)
    try {
      await component.test()
    } finally {
      globalThis.fetch = originalFetch
    }

    assert.equal(seen.length, 1, '測試連線 really probed the relay')
    assert.equal(component.status.code, CODES.token_invalid)
    assert.equal(component.status.tone, 'danger', 'the component must not report a success for a 401')
    assert.equal(component.view.verdict.tone, 'danger')
    assert.equal(component.view.verdict.label, '失敗')

    const text = renderedText(component)
    assert.match(text, /401/, `the rendered page must show the auth failure:\n${text}`)
    assert.match(text, /失敗/, 'the chip says 失敗')
    assert.equal(text.includes('成功'), false, `a green chip is on the page:\n${text}`)
    assert.equal(/按「測試連線」確認 relay 接受/.test(text), false, 'the success sentence replaced the failure')
  })
})

/* ======================================================== 4. the shipped template */

test('the template renders the verdict from the model (the sentence is bound, not decorative)', () => {
  const pug = readRepo(COMPONENT_PUG)
  assert.match(pug, /\{\{\s*view\.verdict\.message\s*\}\}/, 'the failure sentence is not rendered from the model')
  assert.match(pug, /\{\{\s*view\.verdict\.label\s*\}\}/, 'the 成功/失敗 chip is not rendered from the model')
  assert.match(pug, /\[attr\.data-hermes-status\]='view\.verdict\.code'/, 'the acceptance probe reads the code from the model')
  assert.match(pug, /\[class\.chip-danger\]="view\.verdict\.tone === 'danger'"/, 'a danger tone has no red chip')
  assert.equal(/^\s*\.status-message\s+已/m.test(staticText(pug)), false, 'the template hard-codes a verdict sentence')
})

/* ================================================================== 5. mutants */

function mutateInPlace (file, from, to) {
  const original = readFileSync(file, 'utf8')
  assert.ok(original.includes(from), `mutant anchor not found in ${file}: ${from}`)
  writeFileSync(file, original.replace(from, to))
}

test('mutant: the v1.0.261 rewrite (token_invalid reconciled to success) turns the suite red', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-wrong-token-mutant-'))
  scratch.push(dir)
  const file = join(dir, 'settingsView.mjs')
  // Copy the module with its relative imports rewritten so the mutant loads beside the real core.
  const source = readRepo('smartssh/core/settingsView.mjs')
    .replace("from './hermesConnection.mjs'", `from '${pathToFileURL(join(REPO_ROOT, 'smartssh/core/hermesConnection.mjs')).href}'`)
  writeFileSync(file, source)
  mutateInPlace(file, 'const TOKEN_STATE_CODES = new Set([CODES.token_missing])',
    'const TOKEN_STATE_CODES = new Set([CODES.token_missing, CODES.token_invalid])')
  mutateInPlace(file, "if (rejected && !tokenSet) {", "if (false) {")

  const mutated = await import(`${pathToFileURL(file).href}?mutant=1`)
  const view = mutated.settingsView({
    hasToken: true, configured: true, profile: 'code-guy',
    status: { code: CODES.token_invalid, tone: 'danger', message: WRONG_TOKEN_MESSAGE },
  })
  assert.equal(view.verdict.tone, 'success', 'the mutant shows the 401 as a green success — S5 exactly')
  assert.equal(view.verdict.message.includes('401'), false)
  assert.throws(() => assert.equal(view.verdict.tone, 'danger'), /Expected values to be strictly equal/)
})

test('mutant: a component that reports every probe as success turns the suite red', async () => {
  const source = erasableSource().replace(
    "this.status = { code: result.code, message: result.message, tone: result.ok ? 'success' : 'danger' }",
    "this.status = { code: result.code, message: result.message, tone: 'success' }")
  assert.notEqual(source, erasableSource(), 'the mutation must change the component')
  const Component = await loadComponent(source)
  const dir = withSelection(mkdtempSync(join(tmpdir(), 'smartssh-wrong-token-mutant-toggle-')), { token: FAKE_TOKEN })
  scratch.push(dir)
  await withConfigDir(dir, async () => {
    const component = new Component()
    component.config = fakeConfig({})
    component.ngOnInit()
    const originalFetch = globalThis.fetch
    globalThis.fetch = fetch401()
    try {
      await component.test()
    } finally {
      globalThis.fetch = originalFetch
    }
    assert.equal(component.view.verdict.tone, 'success', 'the mutant paints the 401 green')
    assert.throws(() => assert.equal(component.view.verdict.tone, 'danger'), /Expected values to be strictly equal/)
  })
})

test('mutant: dropping the verdict block from the template turns the suite red', () => {
  const pug = readRepo(COMPONENT_PUG)
  const stripped = pug.replace(/\{\{\s*view\.verdict\.message\s*\}\}/g, '')
  assert.notEqual(stripped, pug, 'the mutation must change the template')
  assert.throws(() => assert.match(stripped, /\{\{\s*view\.verdict\.message\s*\}\}/))
})
