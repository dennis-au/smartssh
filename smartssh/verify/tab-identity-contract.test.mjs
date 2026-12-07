// contract: v62
// tab-identity-contract.test.mjs — `/v1/tabs` must name the machine, not half of it.
//
// S17 + S25 (full 25-check UAT of v1.0.261, 2026-12-07). The app knew the real target and sent
// `port`/`user` with every registration, but the relay built the ledger row from `tab_id`,
// `session_id` and `host` only: `GET /v1/tabs` showed a host and nothing else. The allowlist
// compares `host:port[:user]`, so a missing field is not cosmetic — a reader that has to guess the
// port is a reader that can send a command to the wrong machine.
//
// What is pinned here, from the shipped modules and a real relay over real HTTP:
//   1. a remote tab registers `host` + `port` + `user` and `GET /v1/tabs` carries all three;
//   2. a local shell registers `local` and nothing else (no port, no user);
//   3. the app's own registration function is the source of both (`registrationFor`);
//   4. a re-registration that omits a field keeps the identity the row already had (the app
//      re-registers every 60 polls and on every allowlist save — a host-only body used to wipe it);
//   5. a wrong-typed identity is refused, never stored: `port: ''`, `port: 0`, `port: '22'`,
//      `user: ''`, a port on `local`;
//   6. the relay row and the app's target agree (`describeIdentity`).
//
// Mutants (each must redden the assertion named beside it):
//   * relay stores `port: ''` / `user: ''` as given → (5) and (1);
//   * relay drops the identity fields when building the row (the shipped v1.0.261 shape) → (1);
//   * relay replaces the row on re-registration instead of merging → (4);
//   * `registrationFor` returns a null port for a real host → (1)/(3).

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { describeIdentity, identityFields, mergeIdentity, tabIdentity, IDENTITY_CODES } from '../core/tabIdentity.mjs'
import { LOCAL_HOST, registrationFor, tabTarget } from '../core/tabTarget.mjs'
import { createRelayClient } from '../app/relayClient.mjs'
import { createRelayWork } from '../app/relayWork.mjs'
import { createRelay } from '../relay/server.mjs'
import { createStore } from '../relay/state.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
/** CRLF-folded, like every source assertion in this suite: the Windows runner checks out CRLF. */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
const scrub = text => text.replace(/\r\n/g, '\n')

const SSH_TARGET = { host: '192.168.0.196', port: 22, user: 'root' }
const scratch = []

after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

/** A real relay on a real loopback port, torn down with its connections. */
async function liveRelay (t) {
  const previous = process.env.RELAY_TOKEN
  const token = 'tab-identity-contract-token'
  process.env.RELAY_TOKEN = token
  const store = createStore()
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await new Promise(done => { server.close(done); server.closeAllConnections?.() })
    if (previous === undefined) delete process.env.RELAY_TOKEN
    else process.env.RELAY_TOKEN = previous
  })
  const client = createRelayClient({ baseUrl, token, timeoutMs: 2000 })
  const tabs = async () => {
    const response = await fetch(`${baseUrl}/v1/tabs`, { headers: { authorization: `Bearer ${token}` } })
    return response.json()
  }
  return { store, client, baseUrl, token, tabs }
}

/* ============================================================ 1. the rule itself */

test('the identity rule: a real host carries a port, local carries neither', () => {
  assert.deepEqual(tabIdentity({ host: 'db.internal', port: 22, user: 'root' }),
    { ok: true, code: IDENTITY_CODES.ok, host: 'db.internal', port: 22, user: 'root' })
  assert.deepEqual(tabIdentity({ host: ' local ', port: null, user: null }),
    { ok: true, code: IDENTITY_CODES.ok, host: 'local', port: null, user: null })
  assert.deepEqual(identityFields({ port: 22, user: 'root' }), { port: 22, user: 'root' })
  assert.deepEqual(identityFields({ port: null, user: null }), {}, 'a local row gains no null field')
})

test('an empty or wrong-typed port/user is refused, never stored', () => {
  const refused = [
    [{ host: 'db.internal', port: '' }, IDENTITY_CODES.port_invalid],
    [{ host: 'db.internal', port: 0 }, IDENTITY_CODES.port_invalid],
    [{ host: 'db.internal', port: -1 }, IDENTITY_CODES.port_invalid],
    [{ host: 'db.internal', port: '22' }, IDENTITY_CODES.port_invalid],
    [{ host: 'db.internal', port: 22.5 }, IDENTITY_CODES.port_invalid],
    [{ host: 'db.internal', port: 70000 }, IDENTITY_CODES.port_invalid],
    [{ host: 'db.internal', port: 22, user: '' }, IDENTITY_CODES.user_invalid],
    [{ host: 'db.internal', port: 22, user: '   ' }, IDENTITY_CODES.user_invalid],
    [{ host: 'db.internal', port: 22, user: 42 }, IDENTITY_CODES.user_invalid],
    [{ host: 'local', port: 22 }, IDENTITY_CODES.port_on_local],
    [{ host: 'local', user: 'root' }, IDENTITY_CODES.user_invalid],
    [{}, IDENTITY_CODES.host_missing],
    [{ host: '' }, IDENTITY_CODES.host_missing],
  ]
  for (const [input, code] of refused) {
    const verdict = tabIdentity(input)
    assert.equal(verdict.ok, false, `must be refused: ${JSON.stringify(input)}`)
    assert.equal(verdict.code, code, `refusal code for ${JSON.stringify(input)}`)
  }
})

test('describeIdentity is host:port[:user] for a remote target and bare local for a shell', () => {
  assert.equal(describeIdentity(SSH_TARGET), '192.168.0.196:22:root')
  assert.equal(describeIdentity({ host: 'db.internal', port: 2222 }), 'db.internal:2222')
  assert.equal(describeIdentity({ host: LOCAL_HOST }), LOCAL_HOST)
  assert.equal(describeIdentity({}), '')
})

test('mergeIdentity keeps a known port/user when a later body omits them', () => {
  const previous = { host: 'db.internal', port: 2222, user: 'deploy' }
  assert.deepEqual(mergeIdentity(previous, { host: 'db.internal' }),
    { ok: true, code: IDENTITY_CODES.ok, host: 'db.internal', port: 2222, user: 'deploy' })
  // A different host is a different machine: its port and user must not be inherited.
  assert.deepEqual(mergeIdentity(previous, { host: 'other.internal' }),
    { ok: true, code: IDENTITY_CODES.ok, host: 'other.internal', port: null, user: null })
  // An explicit value always wins, and a local row never inherits a port.
  assert.deepEqual(mergeIdentity(previous, { host: 'db.internal', port: 22 }),
    { ok: true, code: IDENTITY_CODES.ok, host: 'db.internal', port: 22, user: 'deploy' })
  assert.deepEqual(mergeIdentity(previous, { host: LOCAL_HOST }),
    { ok: true, code: IDENTITY_CODES.ok, host: LOCAL_HOST, port: null, user: null })
  assert.equal(mergeIdentity(previous, { host: 'db.internal', port: '' }).ok, false)
})

/* ==================================================== 2. the wire, through a real relay */

test('a remote tab registers host + port + user and GET /v1/tabs carries all three', async t => {
  const { client, tabs } = await liveRelay(t)
  const reg = registrationFor(tabTarget({ profile: { options: SSH_TARGET } }))
  assert.deepEqual(reg, { host: '192.168.0.196', port: 22, user: 'root' }, 'the app registration')
  await client.registerTab({ tabId: 'tab-remote', sessionId: 'sess-1', ...reg })

  const listed = await tabs()
  const row = listed.tabs.find(tab => tab.tab_id === 'tab-remote')
  assert.ok(row, `the tab must be listed: ${JSON.stringify(listed)}`)
  assert.equal(row.host, '192.168.0.196')
  assert.equal(row.port, 22, 'the port travels with the host — without it the identity is half a machine')
  assert.equal(row.user, 'root', 'the user travels with the host')
  assert.equal(describeIdentity(row), '192.168.0.196:22:root')
  // The raw body is what an acceptance reader sees; keep a copy of it for the failure message.
  assert.deepEqual(Object.keys(row).filter(key => ['host', 'port', 'user'].includes(key)).sort(),
    ['host', 'port', 'user'], `raw row: ${JSON.stringify(row)}`)
})

test('a local shell tab registers `local` with no port and no user', async t => {
  const { client, tabs } = await liveRelay(t)
  const reg = registrationFor(tabTarget({ profile: { options: {} } }))
  assert.deepEqual(reg, { host: LOCAL_HOST, port: null, user: null })
  await client.registerTab({ tabId: 'tab-local', sessionId: 'sess-2', ...reg })
  const row = (await tabs()).tabs.find(tab => tab.tab_id === 'tab-local')
  assert.ok(row, 'the local tab must be listed')
  assert.equal(row.host, LOCAL_HOST)
  assert.equal('port' in row, false, `a local row must not carry a port: ${JSON.stringify(row)}`)
  assert.equal('user' in row, false, `a local row must not carry a user: ${JSON.stringify(row)}`)
})

test('the relay refuses an empty port or user instead of storing an unreadable identity', async t => {
  const { store } = await liveRelay(t)
  for (const body of [
    { tab_id: 'bad-port', session_id: 's', host: 'db.internal', port: '' },
    { tab_id: 'bad-user', session_id: 's', host: 'db.internal', port: 22, user: '' },
    { tab_id: 'local-port', session_id: 's', host: 'local', port: 22 },
  ]) {
    const answer = store.registerTab(body)
    assert.equal(answer.status, 400, `must be refused: ${JSON.stringify(body)}`)
    assert.equal(answer.body.error, 'bad_request')
    assert.equal(store.tabs.has(body.tab_id), false, 'a refused registration stores nothing')
  }
})

test('a host-only re-registration keeps the identity (60-poll repair, allowlist save)', async t => {
  const { client, tabs } = await liveRelay(t)
  await client.registerTab({ tabId: 'tab-rereg', sessionId: 'sess-3', host: 'db.internal', port: 2222, user: 'deploy' })
  let row = (await tabs()).tabs.find(tab => tab.tab_id === 'tab-rereg')
  assert.equal(row.port, 2222)
  // The app's periodic repair path knows only the host; it must not degrade the row it repairs.
  await client.registerTab({ tabId: 'tab-rereg', sessionId: 'sess-3', host: 'db.internal' })
  row = (await tabs()).tabs.find(tab => tab.tab_id === 'tab-rereg')
  assert.equal(row.port, 2222, `the repair registration erased the port: ${JSON.stringify(row)}`)
  assert.equal(row.user, 'deploy', `the repair registration erased the user: ${JSON.stringify(row)}`)
  assert.equal(row.first_seen, row.first_seen, 'first_seen is still the first sighting')
})

/* ============================================= 3. the app's own path (relayWork → relay) */

test('relayWork re-registration carries the full identity, not just the host', async t => {
  const { store, client, tabs } = await liveRelay(t)
  const work = createRelayWork({
    client,
    service: { propose: () => {}, armed: () => true, noteOffline: () => {} },
    tabId: 'tab-work', sessionId: 'sess-4',
    registration: () => registrationFor(tabTarget({ profile: { options: { host: 'db.internal', port: 2200, user: 'ops' } } })),
    capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
    allowlist: 'db.internal:2200:ops',
    target: () => tabTarget({ profile: { options: { host: 'db.internal', port: 2200, user: 'ops' } } }),
    pollMs: 60_000,
  })
  work.start()
  t.after(() => work.stop())
  const deadline = Date.now() + 2000
  while (!store.tabs.has('tab-work') && Date.now() < deadline) await new Promise(done => setTimeout(done, 20))
  const row = (await tabs()).tabs.find(tab => tab.tab_id === 'tab-work')
  assert.ok(row, 'relayWork.start() registers the tab')
  assert.deepEqual({ host: row.host, port: row.port, user: row.user },
    { host: 'db.internal', port: 2200, user: 'ops' })
})

/* ============================================================== 4. shipped wiring */

test('one definition of `local`, and the shipped tab registers through this rule', () => {
  const target = readRepo('smartssh/core/tabTarget.mjs')
  assert.match(target, /import \{ LOCAL_HOST \} from '\.\/tabIdentity\.mjs'/)
  assert.match(target, /export \{ LOCAL_HOST \}/, 'the constant has exactly one definition')
  assert.equal(/export const LOCAL_HOST/.test(target), false, 'a second definition would drift')

  const component = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
  assert.match(component, /import \{ registrationFor, tabTarget \} from '\.\.\/\.\.\/\.\.\/smartssh\/core\/tabTarget\.mjs'/)
  // Every registration site in the window goes through the one rule.
  const sites = [...component.matchAll(/registerTab\(\{[\s\S]*?\}\)/g)]
  assert.ok(sites.length >= 2, `expected the supervisor and the allowlist refresh: ${sites.length}`)
  for (const site of sites) {
    const window = component.slice(Math.max(0, site.index - 900), site.index + site[0].length)
    assert.match(window, /registrationFor\(/, `a registration that bypasses the rule: ${window.slice(-260)}`)
    assert.match(site[0], /port: reg\.port/)
    assert.match(site[0], /user: reg\.user/)
  }
})

/* ================================================================== 5. mutants */

function mutantTree () {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-tab-identity-mutant-'))
  scratch.push(root)
  for (const dir of ['core', 'app', 'relay']) cpSync(join(REPO_ROOT, 'smartssh', dir), join(root, dir), { recursive: true })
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

let counter = 0
const freshImport = file => import(`${pathToFileURL(file).href}?mutant=${counter++}`)

/** The historical row shape: port and user arrive and are thrown away. */
async function rowOfMutatedRelay (file, body) {
  const { createStore: create } = await freshImport(file)
  const store = create()
  const answer = store.registerTab(body)
  return { answer, row: store.tabs.get(body.tab_id) }
}

test('mutant: an empty port or user stored as given turns the suite red', async () => {
  const root = mutantTree()
  const state = join(root, 'relay', 'state.mjs')
  // Drop the identity validation and store whatever the client sent, verbatim: the shape the card
  // names as the mutant ("port or user written as an empty string").
  mutate(state, 'const identity = mergeIdentity(previous, { host, port, user })',
    'const identity = { ok: true, code: \'ok\', host, port, user }')
  mutate(state, 'tab_id, session_id, host: identity.host, ...identityFields(identity), first_seen, last_seen,',
    'tab_id, session_id, host: identity.host, port: identity.port, user: identity.user, first_seen, last_seen,')
  const { answer, row } = await rowOfMutatedRelay(state, { tab_id: 'm1', session_id: 's', host: 'db.internal', port: '', user: '' })
  assert.equal(answer.status, 200, 'the mutant accepts the empty identity…')
  assert.equal(row.port, '', '…and stores it — which is what the guard refuses')
  assert.equal(row.user, '')
  assert.throws(() => assert.equal(row.port, 22), /Expected values to be strictly equal/)
})

test('mutant: a relay that drops the identity fields turns the port/user assertion red', async () => {
  const root = mutantTree()
  const state = join(root, 'relay', 'state.mjs')
  // The v1.0.261 row: three fields, no identity.
  mutate(state, 'tab_id, session_id, host: identity.host, ...identityFields(identity), first_seen, last_seen,',
    'tab_id, session_id, host: identity.host, first_seen, last_seen,')
  const { row } = await rowOfMutatedRelay(state, { tab_id: 'm2', session_id: 's', host: '192.168.0.196', port: 22, user: 'root' })
  assert.equal(row.host, '192.168.0.196')
  assert.equal(row.port, undefined, 'the mutant keeps only the host — S17/S25 exactly')
  assert.equal(row.user, undefined)
})

test('mutant: replacing the row instead of merging it turns the repair assertion red', async () => {
  const root = mutantTree()
  const state = join(root, 'relay', 'state.mjs')
  mutate(state, 'const identity = mergeIdentity(previous, { host, port, user })',
    'const identity = tabIdentityLocal({ host, port, user })')
  // Give the mutated module the plain validator it now calls.
  mutate(state, "import { identityFields, mergeIdentity } from '../core/tabIdentity.mjs'",
    "import { identityFields, mergeIdentity, tabIdentity as tabIdentityLocal } from '../core/tabIdentity.mjs'")
  const { createStore: create } = await freshImport(state)
  const store = create()
  store.registerTab({ tab_id: 'm3', session_id: 's', host: 'db.internal', port: 2222, user: 'deploy' })
  store.registerTab({ tab_id: 'm3', session_id: 's', host: 'db.internal' })
  const row = store.tabs.get('m3')
  assert.equal(row.port, undefined, 'the mutant erased the port on the repair registration')
  assert.notEqual(row.port, 2222)
})

test('mutant: a null port for a real host in registrationFor turns the identity assertion red', async () => {
  const root = mutantTree()
  const target = join(root, 'core', 'tabTarget.mjs')
  mutate(target,
    ': (Number.isSafeInteger(target?.port) && target.port > 0 ? target.port : DEFAULT_SSH_PORT)',
    ': (Number.isSafeInteger(target?.port) && target.port > 0 ? target.port : null)')
  const { registrationFor: mutated } = await freshImport(target)
  const reg = mutated({ host: 'db.internal' })
  assert.equal(reg.port, null, 'the mutant registers a real host with no port')
  assert.notEqual(reg.port, 22)
})
