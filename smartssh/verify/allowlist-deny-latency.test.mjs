// contract: v62
// allowlist-deny-latency.test.mjs — a refused command has to become visible inside 5 s.
//
// S14 (full 25-check UAT of v1.0.261, 2026-12-07): after the last allowlist row was deleted the
// policy was really empty and really survived a restart, but the visible refusal of a pushed command
// took 5.137 s against a 5 s promise (S7 3.137 s, S13 3.379 s were the same path, so the whole
// refusal path — not the policy — was the thing at the edge). The app polls the relay's inbox on a
// fixed 1 s tick and that loop is (re)started by start-up and by the post-save rewire, so the first
// second after a loop start was spent waiting rather than looking.
//
// What is pinned here, against a real relay over real HTTP:
//   1. a proposal pushed while the loop runs is refused and reported rejected on the relay within
//      5 s (the product promise), and the app is told (`proposal_rejected`, `rejected: true`);
//   2. a proposal that arrives just after the loop starts is refused in ≤ 400 ms — the fix, and the
//      assertion that goes red when the short start-up tick is removed;
//   3. the steady cadence is unchanged (≈1 request/s), so the fix does not turn the relay into a
//      busy loop;
//   4. no proposal is executed on the way out: the refusal is a refusal, not a slow approval.
//
// Mutants (each must redden):
//   * an artificial delay before the rejection (the card's 「人為延遲必紅」) → (1);
//   * the short start-up tick removed → (2).

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { createRelayClient } from '../app/relayClient.mjs'
import { createRelayWork, FAST_POLL_MS, FAST_POLLS } from '../app/relayWork.mjs'
import { createRelay } from '../relay/server.mjs'
import { createStore } from '../relay/state.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const scrub = text => text.replace(/\r\n/g, '\n')
const readRepo = rel => scrub(readFileSync(join(REPO_ROOT, rel), 'utf8'))

const TOKEN = 'allowlist-deny-latency-token'
const TAB = 'tab-deny'
const SESSION = 'sess-deny'
const TARGET = { host: '192.168.0.196', port: 22, user: 'root' }
const PROMISE_MS = 5000
const STARTUP_MS = 400
/** When the command is pushed relative to the loop start: after its immediate poll, before the
 *  first steady tick — the window a fixed 1 s cadence wastes. */
const PUSH_AT_MS = 150

const scratch = []
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }) })

const sleep = ms => new Promise(done => setTimeout(done, ms))

async function liveRelay (t) {
  const previous = process.env.RELAY_TOKEN
  process.env.RELAY_TOKEN = TOKEN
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
  const client = createRelayClient({ baseUrl, token: TOKEN, timeoutMs: 2000 })
  /** The agent's half: push a command for this tab (the relay owns the proposal). */
  const propose = async (command = 'echo deny-me') => {
    const response = await fetch(`${baseUrl}/v1/proposal`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tab_id: TAB, session_id: SESSION, risk: 'read', command, why: 'S14' }),
    })
    const body = await response.json()
    assert.ok(body.proposal_id, `the relay must accept the proposal: ${JSON.stringify(body)}`)
    return body.proposal_id
  }
  /** The operator's half: is the refusal on the relay yet? */
  const read = async proposalId => {
    const response = await fetch(`${baseUrl}/v1/proposal/${proposalId}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    return response.json()
  }
  const waitForRejection = async (proposalId, timeoutMs) => {
    const startedAt = Date.now()
    for (;;) {
      const body = await read(proposalId)
      if (body?.status === 'rejected') return { body, elapsed: Date.now() - startedAt }
      if (Date.now() - startedAt > timeoutMs) return { body, elapsed: Date.now() - startedAt }
      await sleep(10)
    }
  }
  return { store, client, baseUrl, propose, read, waitForRejection }
}

/** The app's refusal loop with the empty policy S14 measured: empty list ⇒ every target refused. */
function work ({ client, events, allowlist = '', createWork = createRelayWork, pollMs = 1000 }) {
  return createWork({
    client,
    service: { propose: () => { throw new Error('a refused proposal must never reach the bar') }, armed: () => true, noteOffline: () => {} },
    tabId: TAB, sessionId: SESSION,
    registration: () => ({ host: TARGET.host, port: TARGET.port, user: TARGET.user }),
    target: () => ({ ...TARGET }),
    allowlist: () => allowlist,
    capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
    onEvent: event => events.push({ at: Date.now(), ...event }),
    pollMs,
  })
}

/* ====================================================== 1. the product promise */

test('an empty allowlist refuses a pushed command, visibly, well inside 5 s', { timeout: 20_000 }, async t => {
  const relay = await liveRelay(t)
  const events = []
  const loop = work({ client: relay.client, events })
  loop.start()
  t.after(() => loop.stop())
  // The app's own start-up: register, then the first look at the inbox.
  const deadline = Date.now() + 2000
  while (!relay.store.tabs.has(TAB) && Date.now() < deadline) await sleep(20)
  await sleep(50)

  const proposalId = await relay.propose()
  const { body, elapsed } = await relay.waitForRejection(proposalId, PROMISE_MS + 1000)
  assert.equal(body.status, 'rejected', `the relay still holds the proposal as ${JSON.stringify(body)}`)
  assert.match(String(body.rejection_reason), /target_not_allowed/, 'the refusal names the reason')
  assert.ok(elapsed <= PROMISE_MS, `visible refusal took ${elapsed} ms against a ${PROMISE_MS} ms promise`)

  const rejected = events.filter(event => event.type === 'proposal_rejected')
  assert.equal(rejected.length, 1, 'the app emitted exactly one refusal')
  assert.equal(rejected[0].rejected, true, 'the refusal was really sent to the relay, not only attempted')
  assert.equal(rejected[0].reason, 'allowlist_empty')
  assert.equal(events.some(event => event.type === 'proposal'), false, 'a refused proposal never mounts the bar')
})

test('a command pushed just after the loop starts is refused in ≤ 400 ms', { timeout: 20_000 }, async t => {
  const relay = await liveRelay(t)
  const events = []
  const loop = work({ client: relay.client, events })
  loop.start()
  t.after(() => loop.stop())
  // The loop's immediate poll has already run and the steady tick is a second away: this is the
  // window a fixed 1 s tick turned into a full second of nothing (S14: 5.137 s measured).
  await sleep(PUSH_AT_MS)
  const proposedAt = Date.now()
  const proposalId = await relay.propose()
  const { body, elapsed } = await relay.waitForRejection(proposalId, PROMISE_MS)
  assert.equal(body.status, 'rejected', 'the pushed command is refused')
  assert.ok(elapsed <= STARTUP_MS,
    `the refusal took ${elapsed} ms (proposal at +${proposedAt - proposedAt} ms; fast tick ${FAST_POLL_MS} ms × ${FAST_POLLS})`)
  assert.ok(events.some(event => event.type === 'proposal_rejected'))
})

test('the steady cadence stays ~1 request/s (the fix does not busy-loop the relay)', { timeout: 20_000 }, async t => {
  const relay = await liveRelay(t)
  const events = []
  let inboxCalls = 0
  const countingClient = {
    ...relay.client,
    inbox: async tabId => { inboxCalls++; return relay.client.inbox(tabId) },
  }
  const loop = work({ client: countingClient, events })
  loop.start()
  t.after(() => loop.stop())
  await sleep(2500)
  // 1 immediate + FAST_POLLS (200 ms × 5 within the first second) + ~1/s afterwards.
  assert.ok(inboxCalls <= 9, `too many inbox requests in 2.5 s: ${inboxCalls}`)
  assert.ok(inboxCalls >= 4, `the loop stopped polling: ${inboxCalls}`)
})

test('the shipped tab uses the one-second steady tick and the short start-up tick', () => {
  const source = readRepo('smartssh/app/relayWork.mjs')
  assert.match(source, /export const FAST_POLL_MS = 200/)
  assert.match(source, /timer = setInterval\(poll, pollMs\)/, 'the steady tick is unchanged')
  assert.match(source, /const fast = setTimeout\(poll, FAST_POLL_MS \* i\)/)
  const component = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
  assert.match(component, /pollMs: 1000/, 'the tab still asks for a one-second steady tick')
  assert.match(component, /this\.smartsshRelayWork\.start\(\)/, 'the loop is still started by the tab')
})

/* ================================================================== 2. mutants */

function mutantRelayWork ({ delayMs = 0, dropFastTick = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-deny-latency-mutant-'))
  scratch.push(root)
  for (const dir of ['core', 'app', 'relay']) cpSync(join(REPO_ROOT, 'smartssh', dir), join(root, dir), { recursive: true })
  const file = join(root, 'app', 'relayWork.mjs')
  let source = readRepo('smartssh/app/relayWork.mjs')
  if (dropFastTick) {
    const from = "    for (let i = 1; i <= FAST_POLLS; i++) {\n      const fast = setTimeout(poll, FAST_POLL_MS * i)\n      fast.unref?.()\n      fastTimers.push(fast)\n    }\n"
    assert.ok(source.includes(from), 'the fast-tick block is not where the mutant expects it')
    source = source.replace(from, '')
  }
  if (delayMs > 0) {
    const from = '            const verdict = checkTarget(currentAllowlist(), currentTarget())'
    assert.ok(source.includes(from), 'the refusal decision is not where the mutant expects it')
    source = source.replace(from, `            await new Promise(done => setTimeout(done, ${delayMs}))\n${from}`)
  }
  writeFileSync(file, source)
  return file
}

/** The measured scenario, run against a mutated copy of the loop. */
async function runMutant (t, file) {
  const { createRelayWork: createWork } = await import(`${pathToFileURL(file).href}?mutant=${Date.now()}`)
  const relay = await liveRelay(t)
  const events = []
  const loop = createWork({
    client: relay.client,
    service: { propose: () => {}, armed: () => true, noteOffline: () => {} },
    tabId: TAB, sessionId: SESSION,
    registration: () => ({ host: TARGET.host, port: TARGET.port, user: TARGET.user }),
    target: () => ({ ...TARGET }),
    allowlist: () => '',
    capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
    onEvent: event => events.push(event),
    pollMs: 1000,
  })
  loop.start()
  t.after(() => loop.stop())
  await sleep(PUSH_AT_MS)
  const proposalId = await relay.propose()
  return relay.waitForRejection(proposalId, PROMISE_MS + 6000)
}

test('mutant: an artificial delay before the refusal turns the 5 s promise red', { timeout: 30_000 }, async t => {
  const { elapsed, body } = await runMutant(t, mutantRelayWork({ delayMs: 5500 }))
  assert.equal(body.status, 'rejected', 'the mutant still refuses, only late')
  assert.ok(elapsed > PROMISE_MS, `the mutant answered in ${elapsed} ms — the assertion above must fail on it`)
  assert.throws(() => assert.ok(elapsed <= PROMISE_MS, 'promise'), /promise/)
})

test('mutant: removing the short start-up tick turns the 400 ms assertion red', { timeout: 30_000 }, async t => {
  const { elapsed, body } = await runMutant(t, mutantRelayWork({ dropFastTick: true }))
  assert.equal(body.status, 'rejected', 'the mutant still refuses, only on the slow tick')
  assert.ok(elapsed > STARTUP_MS * 2, `the mutant answered in ${elapsed} ms — only the fast tick can beat ${STARTUP_MS} ms`)
  assert.throws(() => assert.ok(elapsed <= STARTUP_MS, 'startup'), /startup/)
})
