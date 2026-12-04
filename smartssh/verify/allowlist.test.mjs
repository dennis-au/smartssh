// contract: v59
// smartssh/verify/allowlist.test.mjs — the operator's SSH-target allowlist, end to end and headless.
//
// Four things have to be true, and each one is proven here:
//   1. SMARTSSH_ALLOWED_TARGETS parses `host:port[:user]` and an empty value denies EVERYTHING
//      (there is no allow-all default anywhere in the chain);
//   2. matching is normalised — host case, default port 22, localhost/127.0.0.1 — while a user
//      that is written must match;
//   3. a relay proposal whose tab target is not listed is rejected back to the relay with a reason
//      that carries `target_not_allowed`, and it never reaches the bar;
//   4. the shipped app wires both gates (the SSH tab's session setup and the relay work), so the
//      modules cannot be correct and unused.
//
// Plus the mutant half: for every guard there is a copy of the module with that guard taken away,
// and the assertion that guards it must go RED on that copy. A test that cannot fail proves nothing;
// the mutation is run here rather than trusted to a reviewer.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import {
  ALLOW, ALLOWLIST_ENV, DENY_EMPTY, DENY_INVALID, DENY_TARGET,
  checkTarget, normalizeTarget, parseAllowlist, rejectReasonFor,
} from '../core/allowlist.mjs'
import { createRelayClient } from '../app/relayClient.mjs'
import { createRelayWork } from '../app/relayWork.mjs'
import { createRelay } from '../relay/server.mjs'
import { createStore } from '../relay/state.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
/** `.replace(/\r\n/g, '\n')` everywhere: the Windows runner checks out CRLF, and every assertion
 *  here is about tokens, not about byte layout (run 55 was red on Windows for exactly this). */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

/* --------------------------------------------------------------- assertion helpers
 * Each helper is named for the property it protects, because the mutant half calls the same
 * helpers against a mutated module and requires them to throw.
 */

function assertEmptyListDeniesEverything (check) {
  for (const raw of [undefined, null, '', '   ', ' , , ']) {
    const verdict = check(raw, { host: 'db.internal', port: 22, user: 'root' })
    assert.equal(verdict.allowed, false, `an empty allowlist must deny (raw=${JSON.stringify(raw)})`)
    assert.equal(verdict.reason, DENY_EMPTY, `an empty allowlist reports ${DENY_EMPTY}`)
    assert.match(verdict.message, /SMARTSSH_ALLOWED_TARGETS/, 'the reason names the switch to fix')
  }
}

function assertEmptyListHasNoAllowAllDefault (check = checkTarget, parse = parseAllowlist) {
  // The old shape this pins: "no configuration = the machine is trusted". It must stay impossible.
  assert.equal(check(undefined, { host: 'anywhere.example' }).allowed, false)
  assert.equal(parse(undefined).entries.length, 0)
  assert.equal(parse('').entries.length, 0)
}

function assertHitPasses (check) {
  const verdict = check('10.0.0.5:22:root,db.internal:2222', { host: 'db.internal', port: 2222, user: 'deploy' })
  assert.equal(verdict.allowed, true)
  assert.equal(verdict.reason, ALLOW)
  assert.equal(verdict.target.port, 2222)
  const second = check('10.0.0.5:22:root,db.internal:2222', { host: '10.0.0.5', port: 22, user: 'root' })
  assert.equal(second.allowed, true)
}

function assertHostCaseInsensitive (check) {
  assert.equal(check('DB.Internal:2222', { host: 'db.internal', port: 2222 }).allowed, true)
  assert.equal(check('db.internal:2222', { host: 'dB.INTERNAL', port: 2222 }).allowed, true)
}

function assertPortDefaultsTo22 (check) {
  // an entry without a port covers the default port, on the entry side and the target side
  assert.equal(check('db.internal', { host: 'db.internal', port: 22 }).allowed, true)
  assert.equal(check('db.internal', { host: 'db.internal' }).allowed, true)
  assert.equal(check('db.internal:22', { host: 'db.internal' }).allowed, true)
  // ... and it is NOT a wildcard over ports
  const wrongPort = check('db.internal:22', { host: 'db.internal', port: 2222 })
  assert.equal(wrongPort.allowed, false)
  assert.equal(wrongPort.reason, DENY_TARGET)
}

function assertLocalhostIsLoopback (check) {
  assert.equal(check('localhost:22', { host: '127.0.0.1', port: 22 }).allowed, true)
  assert.equal(check('127.0.0.1:22', { host: 'localhost', port: 22 }).allowed, true)
  // and loopback is still one host, not a family: another address is not covered
  assert.equal(check('localhost:22', { host: '127.0.0.2', port: 22 }).allowed, false)
}

function assertUserMustMatchWhenWritten (check) {
  const mismatch = check('db.internal:22:root', { host: 'db.internal', port: 22, user: 'hermes' })
  assert.equal(mismatch.allowed, false, 'an entry that names a user covers only that user')
  assert.equal(mismatch.reason, DENY_TARGET)
  assert.equal(check('db.internal:22:root', { host: 'db.internal', port: 22, user: 'root' }).allowed, true)
  // a bare entry is a host-level allow: any user of that host/port
  assert.equal(check('db.internal:22', { host: 'db.internal', port: 22, user: 'hermes' }).allowed, true)
  // but a target that names no user is not covered by a user-scoped entry
  assert.equal(check('db.internal:22:root', { host: 'db.internal', port: 22 }).allowed, false)
  // user names are case-sensitive (Unix), unlike hosts
  assert.equal(check('db.internal:22:Root', { host: 'db.internal', port: 22, user: 'root' }).allowed, false)
}

function assertTargetOutsideDenied (check) {
  const verdict = check('10.0.0.5:22', { host: '10.0.0.6', port: 22 })
  assert.equal(verdict.allowed, false)
  assert.equal(verdict.reason, DENY_TARGET)
  assert.match(verdict.message, /10\.0\.0\.6:22/)
  const reject = rejectReasonFor(verdict)
  assert.ok(reject.startsWith('target_not_allowed'), `reject reason starts with the code: ${reject}`)
}

function assertUnparsableEntriesNeverWiden (check) {
  const parsed = parseAllowlist('::22,db.internal:abc,db.internal:0,,10.0.0.5:22:root,')
  assert.deepEqual(parsed.entries, [{ host: '10.0.0.5', port: 22, user: 'root' }],
    'only the valid entry survives; a typo cannot become a wildcard')
  assert.equal(parsed.invalid.length, 3)
  // the list still works, and only for what it actually says
  assert.equal(check(parsed.raw, { host: '10.0.0.5', port: 22, user: 'root' }).allowed, true)
  assert.equal(check(parsed.raw, { host: 'db.internal', port: 22 }).allowed, false)
  // a list where EVERY entry is broken denies everything, like an empty list
  const allBroken = check('::22,host:abc', { host: 'host', port: 22 })
  assert.equal(allBroken.allowed, false)
  assert.equal(allBroken.reason, DENY_EMPTY)
}

function assertInvalidTargetDenied (check) {
  for (const target of [{}, { host: '' }, { host: 'db.internal', port: 'abc' },
    { host: 'db.internal', port: 0 }, { host: 'db.internal', port: 70000 }]) {
    const verdict = check('db.internal:22', target)
    assert.equal(verdict.allowed, false, `invalid target must be denied: ${JSON.stringify(target)}`)
    assert.equal(verdict.reason, DENY_INVALID)
  }
  assert.equal(normalizeTarget({ host: ' db.internal ', port: '22 ' }).target.port, 22)
}

/* --------------------------------------------------------------- 1-2. the pure module */

test('an empty allowlist denies every target (fail-closed, no allow-all default)', () => {
  assertEmptyListDeniesEverything(checkTarget)
  assertEmptyListHasNoAllowAllDefault()
  assert.equal(ALLOWLIST_ENV, 'SMARTSSH_ALLOWED_TARGETS')
})

test('a listed target passes, including the port and the user', () => {
  assertHitPasses(checkTarget)
})

test('host comparison is case-insensitive', () => {
  assertHostCaseInsensitive(checkTarget)
})

test('a missing port means 22 on both sides, and nothing wider', () => {
  assertPortDefaultsTo22(checkTarget)
})

test('localhost and 127.0.0.1 are the same host', () => {
  assertLocalhostIsLoopback(checkTarget)
})

test('a user written in the entry must match; a bare entry covers any user', () => {
  assertUserMustMatchWhenWritten(checkTarget)
})

test('a target outside the list is denied with a readable reason', () => {
  assertTargetOutsideDenied(checkTarget)
})

test('unparsable entries are reported, never widened into a wildcard', () => {
  assertUnparsableEntriesNeverWiden(checkTarget)
})

test('an unusable target (no host, bad port) is denied instead of guessed at', () => {
  assertInvalidTargetDenied(checkTarget)
})

/* --------------------------------------------------------------- 3. the relay proposal path */

function workFixture ({ allowlist, target, host = 'db.internal', inbox }, createWork = createRelayWork) {
  const rejected = []
  const proposed = []
  const events = []
  const client = {
    async inbox () { return { items: inbox } },
    async pushContext () { return {} },
    async rejectProposal (proposalId, { reason } = {}) { rejected.push({ proposalId, reason }); return { status: 'rejected' } },
  }
  const service = { propose: item => proposed.push(item), armed: () => true, noteOffline: () => {} }
  const work = createWork({
    client, service, tabId: 'tab-1', sessionId: 'session-1', host,
    capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
    allowlist, target,
    onProposal: item => proposed.push(item),
    onEvent: event => events.push(event),
  })
  return { work, rejected, proposed, events }
}

const proposalItem = id => ({ kind: 'proposal', proposal_id: id, command: 'echo hello', risk: 'read', why: 'check' })

function assertProposalRejectedWhenTargetNotListed (createWork = workFixture) {
  // the tab is db.internal:22 as hermes; the list only has 10.0.0.5
  const { work, rejected, proposed, events } = createWork({
    allowlist: '10.0.0.5:22',
    target: { host: 'db.internal', port: 22, user: 'hermes' },
    inbox: [proposalItem('prop-denied')],
  })
  return work.poll().then(() => {
    assert.equal(rejected.length, 1, 'the refusal is sent to the relay, not swallowed')
    assert.equal(rejected[0].proposalId, 'prop-denied')
    assert.match(rejected[0].reason, /target_not_allowed/, `reason carries the code: ${rejected[0].reason}`)
    assert.match(rejected[0].reason, /db\.internal:22/, 'and names the refused target')
    assert.equal(proposed.length, 0, 'a refused proposal never reaches the bar')
    const event = events.find(e => e.type === 'proposal_rejected')
    assert.ok(event, 'the refusal is observable')
    assert.equal(event.reason, DENY_TARGET)
    assert.equal(event.rejected, true)
    return { rejected, proposed, events }
  })
}

function assertProposalDeliveredWhenTargetListed (createWork = workFixture) {
  const { work, rejected, proposed } = createWork({
    allowlist: 'db.internal:22',
    target: { host: 'db.internal', port: 22, user: 'hermes' },
    inbox: [proposalItem('prop-allowed')],
  })
  return work.poll().then(() => {
    assert.equal(rejected.length, 0, 'a listed target is never rejected')
    assert.equal(proposed.length, 1)
    assert.equal(proposed[0].proposal_id, 'prop-allowed')
  })
}

function assertEmptyListRejectsProposal (createWork = workFixture) {
  const { work, rejected, proposed } = createWork({
    allowlist: '', target: { host: 'db.internal', port: 22 }, inbox: [proposalItem('prop-empty')],
  })
  return work.poll().then(() => {
    assert.equal(rejected.length, 1, 'with no allowlist configured a proposal is rejected, not executed')
    assert.match(rejected[0].reason, /target_not_allowed/)
    assert.equal(proposed.length, 0)
  })
}

test('a proposal whose tab target is not in the allowlist is auto-rejected with target_not_allowed', async () => {
  await assertProposalRejectedWhenTargetNotListed()
})

test('a proposal on a listed target is delivered and not rejected', async () => {
  await assertProposalDeliveredWhenTargetListed()
})

test('no allowlist at all rejects the proposal (the app cannot be talked into a default allow)', async () => {
  await assertEmptyListRejectsProposal()
})

test('the target falls back to the registered host when the caller passes no target object', async () => {
  const { work, rejected } = workFixture({
    allowlist: '10.0.0.5:22', host: 'db.internal', target: undefined, inbox: [proposalItem('prop-host')],
  })
  await work.poll()
  assert.equal(rejected.length, 1, 'host-only target is judged by the same rule')
})

test('an unlisted proposal is really rejected on a live relay (real client, real POST)', async () => {
  // The fake client above proves the decision; this proves the wire. `POST /v1/proposal/<id>/reject`
  // is the contract, so the relay's own stored proposal must come back `rejected`.
  const switchName = 'RELAY_TOKEN'
  const token = 'allowlist-e2e-relay-token'
  process.env[switchName] = token
  const store = createStore()
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const client = createRelayClient({ baseUrl, token, timeoutMs: 2000 })
  try {
    await client.registerTab({ tabId: 'tab-live', sessionId: 'sess-live', host: 'db.internal' })
    const created = await fetch(`${baseUrl}/v1/proposal`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        tab_id: 'tab-live', session_id: 'sess-live', risk: 'read', command: 'echo hi', why: 'live',
      }),
    }).then(response => response.json())
    assert.ok(created.proposal_id, `the relay must accept the proposal: ${JSON.stringify(created)}`)

    const events = []
    const work = createRelayWork({
      client,
      service: {
        propose: () => { throw new Error('an unlisted proposal must never reach the bar') },
        armed: () => true,
        noteOffline: () => {},
      },
      tabId: 'tab-live', sessionId: 'sess-live', host: 'db.internal',
      allowlist: '10.0.0.5:22',
      target: { host: 'db.internal', port: 22, user: 'hermes' },
      capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
      onEvent: event => events.push(event),
    })
    await work.poll()
    work.stop()

    const stored = store.getProposal(created.proposal_id)
    // state.mjs returns the HTTP-shaped wrapper: {status: 200, body: {...}}
    assert.equal(stored.status, 200, `the relay still knows the proposal: ${JSON.stringify(stored)}`)
    assert.equal(stored.body.status, 'rejected', 'the relay itself holds the rejection')
    assert.match(stored.body.rejection_reason, /target_not_allowed/)
    assert.ok(events.some(event => event.type === 'proposal_rejected' && event.rejected === true),
      'the refusal is reported to the app as sent, not just attempted')
  } finally {
    await new Promise(resolvePromise => { server.close(resolvePromise); server.closeAllConnections?.() })
    delete process.env[switchName]
  }
})

/* --------------------------------------------------------------- 4. the shipped wiring */

test('the SSH tab gates session setup on the allowlist and shows the reason', () => {
  const tab = readRepo('tabby-ssh/src/components/sshTab.component.ts')
  // Contract change (agent command path, 2026-12-04): the policy is the operator's Settings list,
  // with SMARTSSH_ALLOWED_TARGETS as an optional lock — not the environment variable alone. The
  // assertion below used to pin `env[ALLOWLIST_ENV] ?? ''`; it now pins the shared resolver, because
  // a gate that reads a different list than the proposal path is the silent-refusal defect.
  assert.match(tab, /import \{ checkTarget \} from '\.\.\/\.\.\/\.\.\/smartssh\/core\/allowlist\.mjs'/)
  assert.match(tab, /import \{ resolveAllowlist \} from '\.\.\/\.\.\/\.\.\/smartssh\/app\/allowlistStore\.mjs'/,
    'the session gate reads the same policy the proposal path reads')
  assert.match(tab, /const policy = resolveAllowlist\(\{ config: this\.config, env \}\)/,
    'the gate resolves Settings + the optional environment lock')
  assert.match(tab, /checkTarget\(policy\.raw, \{/, 'and checks the resolved list, never a placeholder')
  const setup = /async setupOneSession[\s\S]*?\n {8}let session/.exec(tab)
  assert.ok(setup, 'setupOneSession is still the session entry point')
  assert.match(setup[0], /assertSmartSSHTargetAllowed\(profile\)/, 'the gate runs before a session exists')
  assert.match(tab, /if \(!verdict\.allowed\) \{\s*throw new Error\(verdict\.message\)/, 'refusal is an error, never a silent return')
  const catchBlock = /catch \(e\) \{[\s\S]*?this\.notifications\.error\(message\)[\s\S]*?return\n {12}\}/.exec(tab)
  assert.ok(catchBlock, 'the failure is written to the terminal AND raised as a notification')
})

test('the terminal tab passes the live allowlist and the tab\'s real target to createRelayWork', () => {
  const base = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
  const call = /createRelayWork\(\{[\s\S]*?\n {8}\}\)/.exec(base)
  assert.ok(call, 'the single production createRelayWork call is still there')
  // Contract change (agent command path, 2026-12-04): the allowlist is read live from the app
  // config (Settings) on every poll, with the environment variable as a lock. The old assertion
  // pinned the environment-only reader — the exact defect the card names.
  assert.match(call[0], /allowlist: createAllowlistReader\(\{ config: this\.config \}\)/,
    'the allowlist reader follows Settings, live')
  assert.match(call[0], /target: \(\) => this\.smartSSHTarget\(\)/,
    'the tab reports its real host/port/user, not just a host name')
  assert.match(call[0], /registration: \(\) => registrationFor\(this\.smartSSHTarget\(\)\)/,
    'and its registration carries the same real target')
})

test('relayWork refuses before it proposes, and the refusal is a real POST', () => {
  const work = readRepo('smartssh/app/relayWork.mjs')
  const branch = /else if \(kind === 'proposal'\) \{[\s\S]*?const verdict = checkTarget\(currentAllowlist\(\), currentTarget\(\)\)/.exec(work)
  assert.ok(branch, 'the proposal branch consults the allowlist before anything else')
  assert.match(work, /await client\.rejectProposal\(item\.proposal_id, \{ reason \}\)/)
  assert.match(work, /const reason = rejectReasonFor\(verdict\)/)
})

test('this suite exists in the discovered set (it is a *.test.mjs under smartssh/)', () => {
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
  assert.ok(found.some(file => file.endsWith(join('verify', 'allowlist.test.mjs'))))
})

/* --------------------------------------------------------------- 5. mutants
 * A copy of the module with one guard removed must make the matching assertion go red. The copy is
 * written under a temp dir with the same relative layout (relayWork imports ../core/allowlist.mjs
 * and ./relayClient.mjs), imported fresh, and then the SAME helper that passes above is required to
 * throw. If a mutant survives, the guard is decoration and this suite fails.
 */

const scrub = text => text.replace(/\r\n/g, '\n')

function copyModuleTree () {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-allowlist-'))
  // Whole directories, not two files: relayWork -> relayClient -> pushPayload is a real chain, and
  // a copy that misses one link fails at import time instead of proving anything.
  cpSync(join(REPO_ROOT, 'smartssh/core'), join(root, 'core'), { recursive: true })
  cpSync(join(REPO_ROOT, 'smartssh/app'), join(root, 'app'), { recursive: true })
  return root
}

/** Replace exactly one occurrence; fail loudly when the mutant did not apply. */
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

const roots = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

async function mutantCore (name, apply) {
  const root = copyModuleTree()
  roots.push(root)
  const file = join(root, 'core/allowlist.mjs')
  apply(file)
  return { name, module: await freshImport(file) }
}

test('mutant: removing the user comparison turns the user-mismatch assertion red', async () => {
  const { module } = await mutantCore('no-user-check', file => mutate(
    file,
    'entry.user === null || entry.user === asked.target.user',
    'entry.user === null || true',
  ))
  // the mutation really disabled the guard...
  assert.equal(module.checkTarget('db.internal:22:root', { host: 'db.internal', port: 22, user: 'hermes' }).allowed, true)
  // ...so the assertion that protects it must now fail
  assert.throws(() => assertUserMustMatchWhenWritten(module.checkTarget),
    'a build where the user check is gone must be red on the user-mismatch test')
})

test('mutant: removing the deny branch turns the outside-the-list assertion red', async () => {
  const { module } = await mutantCore('no-deny', file => mutate(file, 'if (!hit) {', 'if (!hit && false) {'))
  assert.equal(module.checkTarget('10.0.0.5:22', { host: '10.0.0.6', port: 22 }).allowed, true)
  assert.throws(() => assertTargetOutsideDenied(module.checkTarget),
    'a build that allows an unlisted target must be red')
})

test('mutant: dropping the port comparison turns the default-port assertion red', async () => {
  const { module } = await mutantCore('no-port-check', file => mutate(
    file, 'entry.port === asked.target.port &&', '',
  ))
  assert.equal(module.checkTarget('db.internal:22', { host: 'db.internal', port: 2222 }).allowed, true)
  assert.throws(() => assertPortDefaultsTo22(module.checkTarget),
    'a build that ignores the port must be red')
})

test('mutant: an allow-all empty default turns the fail-closed assertion red', async () => {
  const { module } = await mutantCore('empty-is-allow', file => mutate(
    file,
    "const text = typeof raw === 'string' ? raw : ''",
    "const text = typeof raw === 'string' && raw.trim() ? raw : '0.0.0.0:22'",
  ))
  // the mutation made "no configuration" mean "one invented entry", the exact allow-all default
  // the card forbids — so the two empty-list assertions must be red on it
  assert.equal(module.parseAllowlist('').entries.length, 1, 'the mutant really did invent an entry')
  assert.equal(module.checkTarget('', { host: 'db.internal', port: 22 }).reason, DENY_TARGET,
    'and no longer reports the empty list')
  assert.throws(() => assertEmptyListDeniesEverything(module.checkTarget),
    'a build with an invented default entry must be red on the empty-list test')
  assert.throws(() => assertEmptyListHasNoAllowAllDefault(module.checkTarget, module.parseAllowlist),
    'and on the no-allow-all-default test')
})

test('mutant: faking the verdict in relayWork lets an unlisted proposal through (assertion red)', async () => {
  const root = copyModuleTree()
  roots.push(root)
  const file = join(root, 'app/relayWork.mjs')
  mutate(file, 'const verdict = checkTarget(currentAllowlist(), currentTarget())',
    "const verdict = { allowed: true, reason: 'allowed', target: null, message: '' }")
  const { createRelayWork: mutatedWork } = await freshImport(file)
  const mutantFixture = options => workFixture(options, mutatedWork)

  // the mutated build really did lose the refusal: the unlisted proposal is delivered
  const evidence = mutantFixture({
    allowlist: '10.0.0.5:22',
    target: { host: 'db.internal', port: 22, user: 'hermes' },
    inbox: [proposalItem('prop-mutant')],
  })
  await evidence.work.poll()
  assert.equal(evidence.rejected.length, 0, 'the mutated build never sends the reject')
  assert.equal(evidence.proposed.length, 1, 'and the unlisted proposal reaches the bar')

  // ... so the auto-reject assertion must be red on that build
  await assert.rejects(
    () => assertProposalRejectedWhenTargetNotListed(mutantFixture),
    'with the allowlist check gone, the auto-reject test must fail',
  )
})
