// contract: v60
// heartbeat-idle.test.mjs — UAT v1.0.256 F1: a tab that produces no output still has to look alive.
//
// The failure this file pins down: `last_seen` moved only inside `context.push`, so an idle tab at
// a prompt and a dead app were indistinguishable (first=last=13:32:59, age 27.2 s). The repair is a
// heartbeat every <= 5 s that moves `last_seen` and nothing else.
//
// Both directions are asserted, because only one of them is a fix:
//   * WITH the heartbeat, 15 s of zero output keeps `last_seen` fresh (>= 2 beats, age <= 5 s);
//   * WITHOUT it, the identical 15 s of zero output goes stale — which is the UAT failure, and is
//     why the first test cannot pass by accident when the beat loop is removed.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { DEFAULT_HEARTBEAT_MS, MAX_HEARTBEAT_MS, createHeartbeat } from '../app/heartbeat.mjs'
import { createRelayClient } from '../app/relayClient.mjs'
import { createStore } from './state.mjs'

const bearer = randomUUID()
process.env.RELAY_TOKEN = bearer
delete process.env.RELAY_DEV
const { createRelay } = await import('./server.mjs')

const TABS = '/v1/tabs'
const PUSH = '/v1/context.push'
const ids = { tab_id: 'tab-hb', session_id: 'sess-hb' }
const tab = { ...ids, host: 'host.test' }
/** The client's register shape (camelCase) — the wire body is built inside relayClient. */
const reg = { tabId: ids.tab_id, sessionId: ids.session_id, host: tab.host }
/** An idle window: 5 lines that never change while the tab is silent. */
const pushInput = {
  session_id: ids.session_id,
  tab_id: ids.tab_id,
  host: tab.host,
  trigger: 'output',
  lines: ['one', 'two', 'three', 'four', 'five'],
  range: { fromLine: 1, toLine: 5 },
}

/**
 * A virtual clock with a virtual timer queue. 15 s of "idle" then costs milliseconds of real time
 * while every timestamp the relay records is a real 15 s apart — the assertion is about the
 * contract, not about how fast this machine happens to be.
 */
function virtualClock (start = 1_000_000) {
  let now = start
  let seq = 0
  const timers = []
  const setTimer = (handler, ms) => {
    const id = ++seq
    timers.push({ id, due: now + Math.max(0, Number(ms) || 0), handler })
    return id
  }
  const clearTimer = id => {
    const index = timers.findIndex(entry => entry.id === id)
    if (index >= 0) timers.splice(index, 1)
  }
  async function advance (ms) {
    const target = now + ms
    while (now < target) {
      const next = timers.reduce((min, entry) => (entry.due < min ? entry.due : min), target)
      now = Math.max(now, Math.min(target, next))
      timers.sort((a, b) => a.due - b.due || a.id - b.id)
      while (timers.length && timers[0].due <= now) {
        const entry = timers.shift()
        await entry.handler()
      }
    }
  }
  return { now: () => now, setTimer, clearTimer, advance, pending: () => timers.length }
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 1))
}

async function start (t) {
  const clock = virtualClock()
  const store = createStore({ now: clock.now })
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()))
    server.closeAllConnections()
  }))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const client = createRelayClient({ baseUrl, token: bearer, timeoutMs: 3000 })
  const get = async path => {
    const response = await fetch(baseUrl + path, { headers: { Authorization: `Bearer ${bearer}` } })
    return { status: response.status, body: await response.json() }
  }
  const tabOf = async id => (await get(TABS)).body.tabs.find(entry => entry.tab_id === id) ?? null
  return { clock, store, client, baseUrl, get, tabOf }
}

test('the contract interval is at most 5 s and defaults to 4 s', () => {
  assert.equal(DEFAULT_HEARTBEAT_MS, 4000)
  assert.ok(MAX_HEARTBEAT_MS <= 5000, 'a heartbeat interval above 5 s breaks the freshness contract')
  assert.ok(DEFAULT_HEARTBEAT_MS <= MAX_HEARTBEAT_MS)
})

test('15 s of zero output keeps last_seen fresh, moves nothing else, and cannot be faked', async t => {
  const { clock, client, get, tabOf } = await start(t)
  const registered = await client.registerTab(reg)
  assert.equal(registered.tab_id, ids.tab_id)
  assert.equal((await client.pushContext(pushInput)).received.line_count, 5)

  const before = await tabOf(ids.tab_id)
  assert.ok(before, 'the tab must be registered before the beat assertion means anything')
  const contextBefore = (await get(`/v1/tabs/${ids.tab_id}/context`)).body

  const heartbeat = createHeartbeat({
    client,
    tabId: ids.tab_id,
    sessionId: ids.session_id,
    // The tab is at a prompt with 34 lines on screen and produces none of them again.
    lineCount: () => 34,
    intervalMs: DEFAULT_HEARTBEAT_MS,
    clock: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  heartbeat.start()
  await settle()

  // Zero output for 15 s. Nothing calls the pusher.
  await clock.advance(15_000)
  await settle()

  const after = await tabOf(ids.tab_id)
  assert.ok(after, 'the tab is still registered')
  assert.ok(after.last_seen > before.last_seen, 'last_seen must move while the tab is idle')
  assert.ok(after.heartbeat_count >= 2, `expected >= 2 beats in 15 s, got ${after.heartbeat_count}`)
  assert.ok(after.last_seen >= clock.now() - MAX_HEARTBEAT_MS,
    `last_seen must be at most ${MAX_HEARTBEAT_MS} ms old while idle (age ${clock.now() - after.last_seen} ms)`)
  assert.ok(heartbeat.beats >= 2, `the heartbeat recorded ${heartbeat.beats} beats`)

  // A beat is liveness, never a push: the counters and the range are untouched.
  const contextAfter = (await get(`/v1/tabs/${ids.tab_id}/context`)).body
  assert.deepEqual(contextAfter.line_count, contextBefore.line_count)
  assert.deepEqual(contextAfter.range, contextBefore.range)
  assert.deepEqual(contextAfter.truncated_lines, contextBefore.truncated_lines)
  // The beat's own (higher) line counter never leaks into the stored context.
  assert.equal(contextAfter.line_count, 5)
})

test('without the heartbeat the identical idle tab goes stale — the F1 failure itself', async t => {
  const { clock, client, tabOf } = await start(t)
  await client.registerTab(reg)
  const before = await tabOf(ids.tab_id)
  // 15 s pass with no push and no beat: exactly what the shipped v1.0.256 did.
  await clock.advance(15_000)
  await settle()
  const after = await tabOf(ids.tab_id)
  assert.equal(after.last_seen, before.last_seen, 'with no beat, last_seen must not move')
  assert.ok(after.last_seen < clock.now() - MAX_HEARTBEAT_MS,
    'this is the bug: an idle tab whose last_seen is older than the freshness window')
  assert.equal(after.heartbeat_count, undefined)
})

test('a beat for a tab the relay does not have is not_found, so the app registers again', async t => {
  const { client } = await start(t)
  // This is the post-restart state: the store is empty and the app still holds the old id.
  await assert.rejects(client.heartbeat({ tabId: 'tab-ghost', sessionId: 'sess-ghost' }),
    error => error.code === 'not_found')
  // Registering the same id turns the same beat into a 200.
  await client.registerTab(reg)
  const body = await client.heartbeat({ tabId: ids.tab_id, sessionId: ids.session_id, lineCount: 1 })
  assert.equal(body.tab_id, ids.tab_id)
  assert.equal(body.heartbeat_count, 1)
})

test('a beat for another session is refused instead of moving the wrong tab', async t => {
  const { client, tabOf } = await start(t)
  await client.registerTab(reg)
  await assert.rejects(client.heartbeat({ tabId: ids.tab_id, sessionId: 'someone-else' }),
    error => error.code === 'not_found')
  assert.equal((await tabOf(ids.tab_id)).heartbeat_count, undefined)
})

test('stop() is idempotent and a stopped heartbeat cannot beat', async t => {
  const { clock, client } = await start(t)
  await client.registerTab(reg)
  const heartbeat = createHeartbeat({
    client,
    tabId: ids.tab_id,
    sessionId: ids.session_id,
    intervalMs: DEFAULT_HEARTBEAT_MS,
    clock: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  heartbeat.start()
  await settle()
  heartbeat.stop()
  const beats = heartbeat.beats
  await clock.advance(20_000)
  heartbeat.stop()
  await settle()
  assert.equal(heartbeat.beats, beats, 'a stopped heartbeat must not beat again')
  assert.equal(clock.pending(), 0, 'stop() must leave no timer behind')
})
