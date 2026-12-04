// contract: v62
// tab-target-registration.test.mjs — the tab ledger must name the machine the operator is on.
//
// Agent command path, 2026-12-04 (user's own Windows box, v1.0.259). `/v1/tabs` reported the active
// tab as `host: local` while the operator was SSH'd into the target. The allowlist compares
// `host:port[:user]`, so `local` could never match a real machine: Hermes could not send a single
// command to the tab the operator was using.
//
// What is proven here:
//   1. an SSH tab's target is the profile's real host/port/user (and the port defaults to 22 only
//      for a real host);
//   2. a local shell tab is `local`, with no port — the one spelling the allowlist can name;
//   3. a tab whose own profile is not populated yet still resolves the real target from its session;
//   4. the registration the app sends carries that target (`host`, plus port/user when it has them);
//   5. the wire really carries it: a real relay stores host `192.168.0.196` and `/v1/tabs` shows it;
//   6. the shipped tab uses this module, so the rule cannot be correct and unused.
//
// Mutants: hard-coding every SSH tab to `local` must redden (1)/(4), and a shipped `smartSSHHost()`
// that returns `local` must redden (6).

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { describeTabTarget, registrationFor, tabTarget } from '../core/tabTarget.mjs'
import { createRelayClient } from '../app/relayClient.mjs'
import { createRelayWork } from '../app/relayWork.mjs'
import { createRelay } from '../relay/server.mjs'
import { createStore } from '../relay/state.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
/** CRLF-fold every read: the Windows runner checks out CRLF and these assertions are about tokens. */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const SSH_PROFILE = { type: 'ssh', options: { host: '192.168.0.196', port: 22, user: 'root' } }
const LOCAL_PROFILE = { type: 'local', options: {} }

/* ------------------------------------------------------------------ assertions */

function assertSshTabReportsItsTarget (resolveTarget) {
  const target = resolveTarget({ profile: SSH_PROFILE })
  assert.equal(target.host, '192.168.0.196', 'an SSH tab reports the real host, never `local`')
  assert.equal(target.port, 22, 'and the port it connected to')
  assert.equal(target.user, 'root', 'and the user it logged in as')
  // A profile without an explicit port is the SSH default; a profile with a broken port must not
  // silently become 22 (`tabTarget` skips that source instead).
  assert.equal(resolveTarget({ profile: { options: { host: 'db.internal' } } }).port, 22)
  assert.equal(resolveTarget({ profile: { options: { host: '192.168.0.50', port: 2222 } } }).port, 2222)
  const reg = registrationFor(target)
  assert.deepEqual(reg, { host: '192.168.0.196', port: 22, user: 'root' },
    'the ledger entry carries the same real target')
  assert.equal(describeTabTarget(target), '192.168.0.196:22:root')
}

function assertLocalTabIsLocal (resolveTarget) {
  const target = resolveTarget({ profile: LOCAL_PROFILE })
  assert.equal(target.host, 'local', 'a local shell tab is `local`')
  assert.equal(target.port, null, 'and it has no port to compare against')
  assert.deepEqual(registrationFor(target), { host: 'local', port: null, user: null })
  assert.equal(describeTabTarget(target), 'local')
  // A missing profile is still a local shell, not a crash and not an invented host.
  assert.equal(resolveTarget({}).host, 'local')
}

function assertSessionProfileIsUsedWhenTheTabFieldIsEmpty (resolveTarget) {
  const target = resolveTarget({
    profile: undefined,
    session: { profile: { options: { host: 'test01.lab', port: 2200, user: 'deploy' } } },
  })
  assert.equal(target.host, 'test01.lab', 'the live session names the machine when the tab field is empty')
  assert.equal(target.port, 2200)
  assert.equal(target.user, 'deploy')
}

/* ------------------------------------------------------------------ 1. the pure rule */

test('an SSH tab registers the real target; a local shell registers `local`', () => {
  assertSshTabReportsItsTarget(tabTarget)
  assertLocalTabIsLocal(tabTarget)
  assertSessionProfileIsUsedWhenTheTabFieldIsEmpty(tabTarget)
})

/* ------------------------------------------------------------------ 2. the registration call */

function workWithRegistration (registration, host = 'local') {
  const registered = []
  const client = {
    async inbox () { return { items: [] } },
    async pushContext () { return {} },
    async registerTab (input) {
      // The relay client requires host; mirror that here so a mutant cannot "pass" by sending junk.
      if (typeof input?.host !== 'string' || input.host.length === 0) throw new Error('host missing')
      registered.push(input)
      return { tab_id: input.tabId }
    },
  }
  const work = createRelayWork({
    client,
    service: { propose: () => ({}), armed: () => false, noteOffline: () => {} },
    tabId: 'tab-1', sessionId: 'session-1', host: () => host,
    registration,
    allowlist: '',
    target: () => ({ host: '192.168.0.196', port: 22, user: 'root' }),
    capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
  })
  return { work, registered }
}

test('the registration carries the real host and the port/user that go with it', async () => {
  const { work, registered } = workWithRegistration(() => registrationFor(tabTarget({ profile: SSH_PROFILE })))
  work.start()
  await new Promise(resolvePromise => setTimeout(resolvePromise, 30))
  work.stop()
  assert.ok(registered.length >= 1, 'the tab registered at least once')
  assert.deepEqual(registered[0], { tabId: 'tab-1', sessionId: 'session-1', host: '192.168.0.196', port: 22, user: 'root' },
    'an SSH tab registers its real target, not `local`')
})

test('a local shell tab registers `local` with no port (the allowlist can name it)', async () => {
  const { work, registered } = workWithRegistration(
    () => registrationFor(tabTarget({ profile: LOCAL_PROFILE })),
    'local',
  )
  work.start()
  await new Promise(resolvePromise => setTimeout(resolvePromise, 30))
  work.stop()
  assert.deepEqual(registered[0], { tabId: 'tab-1', sessionId: 'session-1', host: 'local' },
    'no port and no user on a local shell registration')
})

/* ------------------------------------------------------------------ 3. the wire */

test('the relay ledger shows the real host after an SSH tab registers (192.168.0.196, not local)', async () => {
  process.env.RELAY_TOKEN = 'tab-target-e2e-token'
  const store = createStore()
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const client = createRelayClient({ baseUrl, token: process.env.RELAY_TOKEN, timeoutMs: 2000 })
  try {
    const reg = registrationFor(tabTarget({ profile: SSH_PROFILE }))
    await client.registerTab({ tabId: 'tab-ssh', sessionId: 'sess-ssh', ...reg })
    const listed = await fetch(`${baseUrl}/v1/tabs`, {
      headers: { authorization: `Bearer ${process.env.RELAY_TOKEN}` },
    }).then(response => response.json())
    const tab = listed.tabs.find(entry => entry.tab_id === 'tab-ssh')
    assert.ok(tab, `the tab is in the ledger: ${JSON.stringify(listed)}`)
    assert.equal(tab.host, '192.168.0.196', '`/v1/tabs` names the machine the operator is on')
  } finally {
    await new Promise(resolvePromise => { server.close(resolvePromise); server.closeAllConnections?.() })
    delete process.env.RELAY_TOKEN
  }
})

/* ------------------------------------------------------------------ 4. the shipped wiring */

function assertShippedTabUsesRealTarget (base) {
  assert.match(base, /private smartSSHTarget \(\): \{ host: string, port: number\|null, user: string\|null \} \{\s*return tabTarget\(\{ profile: this\.profile, session: this\.session \}\)/,
    'the tab derives its target from the profile and the live session (tabTarget.mjs)')
  assert.match(base, /private smartSSHHost \(\): string \{\s*return this\.smartSSHTarget\(\)\.host/,
    'the ledger host comes from that target — never a hard-coded `local`')
  assert.match(base, /registration: \(\) => registrationFor\(this\.smartSSHTarget\(\)\)/,
    'the relay work registers the real target')
  const supervisor = /createRelaySupervisor\(\{[\s\S]*?registerTab\(\{[\s\S]*?\n {16}\}\)/.exec(base)
  assert.ok(supervisor, 'the repair path still registers the tab')
  assert.match(supervisor[0], /const reg = registrationFor\(this\.smartSSHTarget\(\)\)/,
    'the reconnect path registers the same real target')
  assert.match(supervisor[0], /port: reg\.port,\s*user: reg\.user,/, 'host, port and user together')
}

test('the shipped terminal tab uses tabTarget for both the ledger and the allowlist', () => {
  assertShippedTabUsesRealTarget(readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts'))
})

/* ------------------------------------------------------------------ 5. mutants */

function mutatedTree () {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-tabtarget-'))
  cpSync(join(REPO_ROOT, 'smartssh/core'), join(root, 'core'), { recursive: true })
  cpSync(join(REPO_ROOT, 'smartssh/app'), join(root, 'app'), { recursive: true })
  return root
}

function mutate (file, from, to) {
  const original = readFileSync(file, 'utf8')
  assert.ok(original.includes(from), `mutant anchor not found in ${file}: ${from}`)
  writeFileSync(file, original.replace(from, to))
}

const roots = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

test('mutant: hard-coding every SSH tab to `local` reddens the target assertions', async () => {
  const root = mutatedTree()
  roots.push(root)
  const file = join(root, 'core/tabTarget.mjs')
  // The exact defect: the profile is ignored and every tab is the local shell.
  mutate(file,
    '  const candidates = [profile?.options, session?.profile?.options, session?.options]',
    '  const candidates = []')
  const mutated = await import(`${pathToFileURL(file).href}?mutant=${Date.now()}`)
  assert.equal(mutated.tabTarget({ profile: SSH_PROFILE }).host, 'local', 'the mutant really lost the target')
  assert.throws(() => assertSshTabReportsItsTarget(mutated.tabTarget),
    'a build where every tab is `local` must be red')
})

test('mutant: a shipped smartSSHHost() that returns `local` reddens the wiring assertion', () => {
  const base = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
  const mutated = base.replace(
    /private smartSSHHost \(\): string \{\s*return this\.smartSSHTarget\(\)\.host\s*\}/,
    'private smartSSHHost (): string {\n        return \'local\'\n    }',
  )
  assert.notEqual(mutated, base, 'the mutant applied to the shipped source')
  assert.throws(() => assertShippedTabUsesRealTarget(mutated),
    'hard-coding the host in the shipped tab must be red')
})
