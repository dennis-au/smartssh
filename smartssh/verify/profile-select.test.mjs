// contract: v59
// profile-select.test.mjs — the app's Hermes profile picker, end to end and headless.
//
// The operator's rule (2026-11-29): SmartSSH must let *them* pick which existing Hermes profile it
// talks to, no new profile is created for it, and Hermes ↔ SmartSSH never talks over SSH. Four
// properties carry that, and each one is proven here against the shipped modules:
//
//   1. the profile list really comes from the relay (`GET /v1/profiles`), sorted, names only;
//   2. an empty selection is fail-closed — no profile ⇒ no fetch is even attempted, with a readable
//      reason (never a silent "offline", never a default profile name);
//   3. a 401 is reported as `token_invalid` and an unreachable relay names the endpoint and the cause,
//      so all three "測試連線" branches are distinguishable;
//   4. the choice round-trips through the settings file, the token lives only in a 0600 file, and the
//      shipped app actually reads the saved selection (no dead UI).
//
// Plus the mutant half from the card: a copy of the module where an empty profile becomes "allow"
// must turn these assertions RED. The mutation runs here rather than being trusted to a reviewer.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import {
  CODES, DEFAULT_RELAY_URL, TABS_PATH,
  describeConnection, listProfiles, normalizeRelayUrl, resolveSelection, testConnection,
} from '../core/hermesConnection.mjs'
import {
  HermesSettingsError, clearHermesToken, describeSettings, readHermesSettings, settingsPath, tokenPath, writeHermesSettings,
} from '../app/hermesSettings.mjs'
import { createRelay } from '../relay/server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
/** `.replace(/\r\n/g, '\n')` everywhere: the Windows runner checks out CRLF and every assertion here
 *  is about tokens, not byte layout. */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const RELAY_TOKEN = 'profile-select-test-token'
const fixtures = []
after(() => { for (const dir of fixtures) rmSync(dir, { recursive: true, force: true }) })

function tempDir (prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  fixtures.push(dir)
  return dir
}

/* ------------------------------------------------------------------ live relay fixture */

/** A relay whose `/v1/profiles` answers a fixture directory, plus the bearer check every route has. */
async function relayWith (t, { profiles = ['project-manager', 'code-guy', 'designer'], dir } = {}) {
  const root = dir ?? tempDir('smartssh-profile-select-root-')
  if (!dir) for (const name of profiles) mkdirSync(join(root, name), { recursive: true })
  const previous = { token: process.env.RELAY_TOKEN, dir: process.env.SMARTSSH_HERMES_PROFILES_DIR }
  process.env.RELAY_TOKEN = RELAY_TOKEN
  process.env.SMARTSSH_HERMES_PROFILES_DIR = root
  delete process.env.RELAY_DEV
  const server = createRelay()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolvePromise => {
    server.close(() => resolvePromise())
    server.closeAllConnections?.()
    if (previous.token === undefined) delete process.env.RELAY_TOKEN
    else process.env.RELAY_TOKEN = previous.token
    if (previous.dir === undefined) delete process.env.SMARTSSH_HERMES_PROFILES_DIR
    else process.env.SMARTSSH_HERMES_PROFILES_DIR = previous.dir
  }))
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, root }
}

/** A port nothing listens on: start a server, keep the port, close it. */
async function closedPortUrl () {
  const server = createRelay()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  await new Promise(resolvePromise => { server.close(resolvePromise); server.closeAllConnections?.() })
  return url
}

/* ------------------------------------------------------------------ named assertions
 * Each helper is named for the property it protects, because the mutant half calls the SAME helper
 * against a mutated module and requires it to throw.
 */

async function assertProfileListComesFromRelay (module, baseUrl) {
  const listed = await module.listProfiles({ relayUrl: baseUrl, token: RELAY_TOKEN })
  assert.equal(listed.ok, true, `the relay answers the picker: ${listed.message}`)
  assert.deepEqual(listed.profiles, ['code-guy', 'designer', 'project-manager'],
    'the list is the relay\'s own answer, sorted, and names only')
  assert.match(listed.message, /3 個 profile/)
  // a wrong token is not an empty list: the picker has to be able to tell the operator which it is
  const denied = await module.listProfiles({ relayUrl: baseUrl, token: 'not-the-token' })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, CODES.token_invalid)
  assert.deepEqual(denied.profiles, [])
  assert.ok(!JSON.stringify(denied).includes('not-the-token'), 'the refused token is never echoed back')
}

async function assertEmptyProfileFailsClosed (module) {
  // 1. the pure decision: no name is not "some name"
  for (const profile of [undefined, null, '', '   ']) {
    const selection = module.resolveSelection({ profile, relayUrl: 'http://127.0.0.1:8787', hasToken: true })
    assert.equal(selection.configured, false, `an empty profile must not configure anything (${JSON.stringify(profile)})`)
    assert.equal(selection.code, CODES.profile_missing)
    assert.match(selection.message, /尚未選擇 Hermes profile|profile/)
    assert.match(selection.message, /停用/, 'the reason says the feature is disabled, not that it is offline')
  }
  // 2. the operational path: fail-closed means fetch is NEVER called
  let calls = 0
  const result = await module.testConnection({
    profile: '', relayUrl: 'http://127.0.0.1:8787', token: RELAY_TOKEN,
    fetchImpl: async () => { calls += 1; throw new Error('must not be called') },
  })
  assert.equal(result.ok, false)
  assert.equal(result.attempted, false, 'with no profile the app does not touch the relay at all')
  assert.equal(calls, 0, 'fetch() must not be invoked when no profile is selected')
  assert.equal(result.code, CODES.profile_missing)
  assert.ok(result.message.length > 20, 'a refusal the user cannot read is a silent failure')
}

async function assertTokenInvalidIsReported (module, baseUrl) {
  const result = await module.testConnection({ profile: 'code-guy', relayUrl: baseUrl, token: 'wrong-token' })
  assert.equal(result.ok, false)
  assert.equal(result.attempted, true)
  assert.equal(result.status, 401)
  assert.equal(result.code, CODES.token_invalid)
  assert.match(result.message, /401/)
  assert.match(result.message, /token/)
  assert.ok(!result.message.includes('wrong-token'), 'the token is never in the message')
}

async function assertUnreachableIsReadable (module, deadUrl) {
  const result = await module.testConnection({ profile: 'code-guy', relayUrl: deadUrl, token: RELAY_TOKEN })
  assert.equal(result.ok, false)
  assert.equal(result.attempted, true)
  assert.equal(result.code, CODES.relay_unreachable)
  assert.ok(result.message.includes(deadUrl), `the message names the endpoint: ${result.message}`)
  assert.match(result.message, /ECONNREFUSED|ECONNRESET|no answer/, 'and carries a real cause')
  assert.match(result.message, /連不上/, 'and is written for a human')
}

async function assertSuccessIsReported (module, baseUrl) {
  const result = await module.testConnection({ profile: 'code-guy', relayUrl: baseUrl, token: RELAY_TOKEN })
  assert.equal(result.ok, true, `a good selection connects: ${result.message}`)
  assert.equal(result.status, 200)
  assert.equal(typeof result.tabs, 'number')
  assert.match(result.message, /已連上 relay/)
}

function assertSettingsRoundTrip (module, dir) {
  const written = module.writeHermesSettings({ dir, profile: 'project-manager', relayUrl: 'http://127.0.0.1:8787', token: 'round-trip-token' })
  assert.equal(written.profile, 'project-manager')
  assert.equal(written.relayUrl, 'http://127.0.0.1:8787')
  assert.equal(written.configured, true)
  // A fresh read is what a restart does: no cache, no carried-over state.
  const reread = module.readHermesSettings({ dir })
  assert.equal(reread.profile, written.profile)
  assert.equal(reread.relayUrl, written.relayUrl)
  assert.equal(reread.hasToken, true)
  assert.equal(reread.configured, true)
  assert.equal(typeof reread.token, 'string', 'the token is readable for the connection...')
  assert.equal(reread.token.length > 0, true)
  assert.ok(!JSON.stringify(reread).includes(reread.token), '...but never in an enumerable field')
  const onDisk = readFileSync(module.settingsPath({ dir }), 'utf8')
  assert.ok(!onDisk.includes('round-trip-token'), 'the token is not in the settings file')
  assert.ok(onDisk.includes('project-manager'), 'the profile is')
}

/* ================================================================== 1. the profile list */

test('the profile picker offers exactly what the relay reports (names only, sorted)', async t => {
  const { baseUrl } = await relayWith(t)
  await assertProfileListComesFromRelay({ listProfiles }, baseUrl)
})

test('the relay route is the contract route, and the app asks for it there', () => {
  assert.equal(new URL(TABS_PATH, DEFAULT_RELAY_URL).pathname, '/v1/tabs')
  // The default endpoint has to be the relay the repo actually ships, or a fresh install's first
  // "測試連線" is red for a reason that has nothing to do with the operator.
  assert.equal(DEFAULT_RELAY_URL, 'http://127.0.0.1:8787')
  assert.match(readRepo('smartssh/hermes/serveRelay.mjs'), /port: 8787/, 'serveRelay ships 8787')
  const module = readRepo('smartssh/core/hermesConnection.mjs')
  assert.equal(PROFILES_PATH_OF(module), '/v1/profiles')
  const server = readRepo('smartssh/relay/server.mjs')
  assert.match(server, /path === '\/v1\/profiles'/, 'the relay serves the route the app calls')
  const contract = readRepo('smartssh/relay-contract.md')
  assert.match(contract, /GET \| `\/v1\/profiles`/, 'the route is in the relay contract table')
  assert.match(contract, /\{"profiles": \[/, 'and the contract shows its body')
})

function PROFILES_PATH_OF (source) {
  const match = /export const PROFILES_PATH = '([^']+)'/.exec(source)
  assert.ok(match, 'PROFILES_PATH is still declared')
  return match[1]
}

/* ================================================================== 2. fail-closed */

test('no profile selected: nothing is configured, nothing is fetched, and the reason is readable', async () => {
  await assertEmptyProfileFailsClosed({ resolveSelection, testConnection, CODES })
})

test('a settings file with no profile stays unconfigured (a restart cannot invent one)', () => {
  const dir = tempDir('smartssh-profile-select-unset-')
  // Hand-written, because writeHermesSettings refuses to persist an empty selection.
  writeFileSync(settingsPath({ dir }), JSON.stringify({ profile: '', relay_url: 'http://127.0.0.1:8787' }))
  writeFileSync(tokenPath({ dir }), 'saved-token', { mode: 0o600 })
  chmodSync(tokenPath({ dir }), 0o600)
  const settings = readHermesSettings({ dir })
  assert.equal(settings.configured, false)
  assert.equal(settings.code, CODES.profile_missing)
  assert.match(settings.message, /停用/)
})

test('missing settings file: unconfigured, no throw, and the file path is named', () => {
  const dir = tempDir('smartssh-profile-select-missing-')
  const settings = readHermesSettings({ dir })
  assert.equal(settings.configured, false)
  assert.equal(settings.profile, '')
  assert.equal(settings.hasToken, false)
  assert.equal(settings.code, CODES.profile_missing)
  assert.ok(settings.settingsFile.endsWith('hermes-connection.json'))
})

/* ================================================================== 3. 401 / unreachable */

test('401 from the relay is reported as token_invalid, with a message that names the fix', async t => {
  const { baseUrl } = await relayWith(t)
  await assertTokenInvalidIsReported({ testConnection, CODES }, baseUrl)
})

test('an unreachable relay names the endpoint and the real cause', async () => {
  await assertUnreachableIsReadable({ testConnection, CODES }, await closedPortUrl())
})

test('a live relay with the right token reports success, so the three branches are distinct', async t => {
  const { baseUrl } = await relayWith(t)
  await assertSuccessIsReported({ testConnection, CODES }, baseUrl)
})

test('a timeout is its own code, not "unreachable"', async () => {
  const result = await testConnection({
    profile: 'code-guy', relayUrl: 'http://127.0.0.1:8787', token: RELAY_TOKEN, timeoutMs: 5,
    fetchImpl: async () => { const error = new Error('aborted'); error.name = 'TimeoutError'; throw error },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, CODES.relay_timeout)
  assert.match(result.message, /timeout|沒有回應/)
})

/* ================================================================== 4. transport: HTTP only */

test('ssh:// (and every non-http scheme) is refused as a transport, not tunnelled', () => {
  for (const raw of ['ssh://127.0.0.1:8787', 'ftp://relay.example', 'ws://127.0.0.1:8787', 'relay:8787']) {
    const verdict = normalizeRelayUrl(raw)
    assert.equal(verdict.ok, false, `${raw} must not be accepted`)
    assert.ok([CODES.relay_url_not_http, CODES.relay_url_invalid].includes(verdict.code), `${raw} → ${verdict.code}`)
  }
  const ssh = normalizeRelayUrl('ssh://127.0.0.1:8787')
  assert.equal(ssh.code, CODES.relay_url_not_http)
  assert.match(ssh.message, /ssh/)
  assert.match(ssh.message, /HTTP/)
  // loopback plain http is the documented default; a remote plain-http relay is refused
  assert.equal(normalizeRelayUrl('http://127.0.0.1:8787').ok, true)
  assert.equal(normalizeRelayUrl('http://localhost:8787').ok, true)
  const remote = normalizeRelayUrl('http://relay.example.com:8787')
  assert.equal(remote.ok, false)
  assert.equal(remote.code, CODES.relay_url_insecure)
  assert.equal(normalizeRelayUrl('https://relay.example.com').ok, true)
  // credentials belong in the 0600 token file, never in the URL
  assert.equal(normalizeRelayUrl('http://user:pw@127.0.0.1:8787').ok, false)
})

test('nothing in the connection path spawns a process or opens an ssh transport', () => {
  for (const rel of ['smartssh/core/hermesConnection.mjs', 'smartssh/app/hermesSettings.mjs']) {
    const source = readRepo(rel)
    assert.ok(!/node:child_process|child_process/.test(source), `${rel} must not shell out`)
    assert.ok(!/\bspawn\(|\bexec\(|\bexecFile\(/.test(source), `${rel} must not spawn`)
    assert.ok(!/ssh2|node-ssh|\bssh\b\s*\(/.test(source), `${rel} must not open an ssh transport`)
  }
})

/* ================================================================== 5. settings round-trip */

test('the selection round-trips: write → read → same values, token only in its 0600 file', () => {
  const dir = tempDir('smartssh-profile-select-roundtrip-')
  assertSettingsRoundTrip({ writeHermesSettings, readHermesSettings, settingsPath, tokenPath }, dir)

  // the token file is 0600 where POSIX modes exist (NTFS has none — say so instead of pretending)
  if (process.platform !== 'win32') {
    assert.equal(statSync(tokenPath({ dir })).mode & 0o777, 0o600, 'the token file is 0600')
    assert.equal(statSync(settingsPath({ dir })).mode & 0o777, 0o600, 'the settings file is 0600 too')
  } else {
    console.log('SKIP (posix mode check): win32 has no POSIX mode bits; privacy comes from ACL inheritance')
  }

  // describeSettings is the only printable shape, and it carries no secret
  const described = describeSettings(readHermesSettings({ dir }))
  assert.equal(described.token_present, true)
  assert.ok(!JSON.stringify(described).includes('round-trip-token'))
  assert.ok(!Object.hasOwn(described, 'token'))

  // a second write with an empty token keeps the stored token (the UI never re-displays it)
  const kept = writeHermesSettings({ dir, profile: 'designer', relayUrl: 'http://127.0.0.1:9000', token: '' })
  assert.equal(kept.profile, 'designer')
  assert.equal(kept.hasToken, true, 'an empty token field means "keep the saved one"')
  // clearing it is a separate, explicit action
  const cleared = clearHermesToken({ dir })
  assert.equal(cleared.hasToken, false)
  assert.equal(cleared.configured, false)
  assert.equal(cleared.code, CODES.token_missing)
  assert.equal(cleared.profile, 'designer', 'clearing the token does not forget the profile')
})

test('an invalid selection is refused BEFORE it reaches the disk', () => {
  const dir = tempDir('smartssh-profile-select-invalid-')
  for (const [payload, code] of [
    [{ profile: '', relayUrl: 'http://127.0.0.1:8787', token: 't' }, CODES.profile_missing],
    [{ profile: '../escape', relayUrl: 'http://127.0.0.1:8787', token: 't' }, CODES.profile_invalid],
    [{ profile: 'netshape/x', relayUrl: 'http://127.0.0.1:8787', token: 't' }, CODES.profile_invalid],
    [{ profile: 'code-guy', relayUrl: 'ssh://127.0.0.1:8787', token: 't' }, CODES.relay_url_not_http],
    [{ profile: 'code-guy', relayUrl: 'http://127.0.0.1:8787', token: '' }, CODES.token_missing],
  ]) {
    assert.throws(() => writeHermesSettings({ dir, ...payload }), (error) => {
      assert.ok(error instanceof HermesSettingsError, `expected HermesSettingsError, got ${error}`)
      assert.equal(error.code, code)
      assert.ok(error.message.length > 10)
      return true
    })
  }
  assert.equal(existsSync(settingsPath({ dir })), false, 'a refused selection writes no settings file')
  assert.equal(existsSync(tokenPath({ dir })), false, 'and no token file')
})

/* ================================================================== 6. shipped wiring */

test('the Settings page carries a "Hermes 連線" section with all four controls', () => {
  const pug = readRepo('tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug')
  const ts = readRepo('tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts')
  assert.match(pug, /Hermes 連線/, 'the section has the operator\'s name')
  assert.match(pug, /profile/i, 'a profile selector')
  assert.match(pug, /relay/i, 'a relay endpoint field')
  assert.match(pug, /type='password'/, 'the token field is masked')
  assert.match(pug, /\[placeholder\]='DEFAULT_RELAY_URL'/,
    'the default endpoint is a bound value; a bare placeholder renders the literal field name')
  assert.match(pug, /測試連線/, 'a test-connection button')
  // the three outcomes are rendered from the machine code, not from a truthy check: the template
  // publishes the code and the copy comes from the core module (one wording, not two)
  assert.match(pug, /data-hermes-status/, 'the verdict code is rendered as an attribute')
  assert.match(ts, /statusMessage/, 'the copy comes from the core module, not a second wording')
  assert.match(ts, /result\.ok \? 'success' : 'danger'/, 'ok and failure are styled apart')
  const core = readRepo('smartssh/core/hermesConnection.mjs')
  assert.match(core, /token_invalid/)
  assert.match(core, /relay_unreachable/)
  assert.match(core, /relay_timeout/)
  // wired into the settings tab list (a component nobody can reach is not a feature)
  assert.match(readRepo('tabby-terminal/src/settings.ts'), /HermesConnectionSettingsTabProvider/)
  assert.match(readRepo('tabby-terminal/src/index.ts'), /HermesConnectionSettingsTabProvider/)
  assert.match(readRepo('tabby-terminal/src/index.ts'), /HermesConnectionSettingsTabComponent/)
})

test('the app resolves its relay configuration from the saved selection, not from a hardcoded profile', () => {
  const base = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
  assert.match(base, /readHermesSettings/, 'the terminal tab reads the saved choice')
  assert.match(base, /hermesConnectionOverrides|resolveHermesRelayOverrides/, 'and turns it into relay overrides')
  const module = readRepo('smartssh/core/hermesConnection.mjs')
  assert.ok(!/DEFAULT_PROFILE|defaultProfile/.test(module), 'there is no default profile constant')
  for (const name of ['code-guy', 'project-manager', 'product-tester', 'designer']) {
    assert.ok(!module.includes(`'${name}'`), `the profile name ${name} must not be hardcoded in the core module`)
    assert.ok(!readRepo('tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts').includes(`'${name}'`),
      `the profile name ${name} must not be hardcoded in the settings UI`)
  }
})

/* ================================================================== 7. mutants
 * A copy of the module tree with one guard removed must make the matching assertion go red. The copy
 * keeps the real relative layout (`app/` imports `../core/` and `../hermes/`), is imported fresh, and
 * then the SAME helper that passes above is required to throw.
 */

const scrub = text => text.replace(/\r\n/g, '\n')

function copyModuleTree () {
  const root = tempDir('smartssh-profile-select-mutant-')
  for (const dir of ['core', 'app', 'hermes']) cpSync(join(REPO_ROOT, 'smartssh', dir), join(root, dir), { recursive: true })
  return root
}

function mutate (file, from, to) {
  const original = scrub(readFileSync(file, 'utf8'))
  assert.ok(original.includes(from), `mutant anchor not found in ${file}: ${from}`)
  const mutated = original.replace(from, to)
  assert.notEqual(mutated, original, 'the mutation must change the source')
  writeFileSync(file, mutated)
  return mutated
}

function freshImport (file) {
  return import(`${pathToFileURL(file).href}?mutant=${Date.now()}-${Math.random()}`)
}

test('mutant: an empty profile that becomes "allow" turns the fail-closed assertion red', async () => {
  const root = copyModuleTree()
  const file = join(root, 'core/hermesConnection.mjs')
  mutate(
    file,
    "const name = typeof profile === 'string' ? profile.trim() : ''",
    "const name = (typeof profile === 'string' && profile.trim()) ? profile.trim() : 'hermes'",
  )
  const mutant = await freshImport(file)
  // the mutation really did invent a profile...
  assert.equal(mutant.resolveSelection({ profile: '', relayUrl: 'http://127.0.0.1:8787', hasToken: true }).configured, true,
    'the mutant now configures a connection with no profile selected')
  // ...so the assertion that protects the fail-closed branch must now fail
  await assert.rejects(
    () => assertEmptyProfileFailsClosed(mutant),
    'a build where an empty profile means "allow" must be RED on the fail-closed test',
  )
})

test('mutant: a settings reader that fills in a default profile turns the unconfigured assertion red', async () => {
  const root = copyModuleTree()
  const file = join(root, 'app/hermesSettings.mjs')
  mutate(
    file,
    "if (typeof parsed.profile === 'string') profile = parsed.profile",
    "profile = (typeof parsed.profile === 'string' && parsed.profile) || 'hermes'",
  )
  const mutant = await freshImport(file)
  const dir = tempDir('smartssh-profile-select-mutant-settings-')
  writeFileSync(join(dir, 'hermes-connection.json'), JSON.stringify({ profile: '', relay_url: 'http://127.0.0.1:8787' }))
  writeFileSync(join(dir, 'hermes-relay-token'), 'mutant-token', { mode: 0o600 })
  chmodSync(join(dir, 'hermes-relay-token'), 0o600)

  const mutated = mutant.readHermesSettings({ dir })
  assert.equal(mutated.configured, true, 'the mutant invented a profile from an empty settings file')

  const assertUnconfigured = module => {
    const settings = module.readHermesSettings({ dir })
    assert.equal(settings.configured, false, 'a settings file naming no profile must stay unconfigured')
    assert.equal(settings.profile, '')
  }
  assert.throws(() => assertUnconfigured(mutant),
    'a build that defaults the profile must be RED on the unconfigured-settings assertion')
  // control: the shipped module still passes the same assertion
  assertUnconfigured({ readHermesSettings })
})

/* ================================================================== 8. discovery */

test('this suite is in the discovered set (a *.test.mjs under smartssh/)', () => {
  const found = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.test.mjs')) found.push(full)
    }
  }
  walk(join(REPO_ROOT, 'smartssh'))
  assert.ok(found.some(file => file.endsWith(join('verify', 'profile-select.test.mjs'))))
})

test('nothing in this suite printed or persisted a token anywhere but the 0600 file', () => {
  // The settings round-trip above wrote a token to a temp dir; the repository must not contain it.
  const banned = ['round-trip-token', RELAY_TOKEN]
  for (const dir of ['smartssh', 'tabby-terminal/src']) {
    const offenders = []
    const walk = base => {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        const full = join(base, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        if (!/\.(mjs|ts|pug|md)$/.test(entry.name)) continue
        const text = readFileSync(full, 'utf8')
        if (banned.some(value => text.includes(value)) && !full.endsWith('profile-select.test.mjs')) offenders.push(full)
      }
    }
    walk(join(REPO_ROOT, dir))
    assert.deepEqual(offenders, [], 'no canary token may be committed in the tree')
  }
})
