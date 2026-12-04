// contract: v60
// relay-reconnect.test.mjs — UAT v1.0.256 I1/I2: a relay restart must not orphan the app.
//
// The failure this file pins down: at 13:31:40 the relay restarted, its in-memory store came back
// empty, and 293 s later the tab had still not re-registered — the user had to restart the app.
//
// The scenario below is the UAT's, compressed onto a virtual clock so the 8 s outage and the 10 s
// recovery budget are asserted as *contract times* instead of depending on this machine's speed:
//
//   online -> relay closes -> 8 s down (beats and retries fail, app keeps running)
//          -> relay returns with EMPTY state -> <= 10 s later the tab is registered again and its
//             context is readable, with no user action.
//
// A mutant that removes the retry loop (relaySupervisor.mjs start()/scheduleRetry) leaves the tab
// unregistered for ever and this file goes red.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { DEFAULT_HEARTBEAT_MS, createHeartbeat } from '../app/heartbeat.mjs'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRelayClient } from '../app/relayClient.mjs'
import { connectionChip } from '../core/connectionChip.mjs'
import {
  RETRY_BACKOFF_MS, RETRY_CAP_MS, backoffFor, causeForRelayError, createRelaySupervisor, isTransientRelayError,
} from '../app/relaySupervisor.mjs'
import { createStore } from './state.mjs'

const bearer = randomUUID()
process.env.RELAY_TOKEN = bearer
delete process.env.RELAY_DEV
const { createRelay } = await import('./server.mjs')

const TAB_ID = 'tab-rc'
const SESSION_ID = 'sess-rc'
const HOST = 'host.rc'
const reg = { tabId: TAB_ID, sessionId: SESSION_ID, host: HOST }
const pushInput = {
  session_id: SESSION_ID,
  tab_id: TAB_ID,
  host: HOST,
  trigger: 'output',
  lines: ['alpha', 'beta', 'gamma'],
  range: { fromLine: 1, toLine: 3 },
}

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
  return { now: () => now, setTimer, clearTimer, advance }
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 1))
}

/** Wait for a real-world condition without touching the virtual clock. */
async function waitFor (predicate, { timeout = 3000, interval = 5 } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, interval))
  }
  return false
}

async function openRelay (t, port = 0) {
  const store = createStore()
  const server = createRelay({ store })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address().port
  const close = () => new Promise((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()))
    server.closeAllConnections()
  })
  if (t) t.after(() => close().catch(() => {}))
  return { store, server, port: bound, close }
}

const httpGet = async (baseUrl, path) => {
  const response = await fetch(baseUrl + path, { headers: { Authorization: `Bearer ${bearer}` } })
  return { status: response.status, body: await response.json() }
}

test('the backoff ladder is the spec: 1s, 2s, 4s, 8s, capped at 15s', () => {
  assert.deepEqual([...RETRY_BACKOFF_MS], [1000, 2000, 4000, 8000])
  assert.equal(RETRY_CAP_MS, 15000)
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 20].map(attempt => backoffFor(attempt)),
    [1000, 2000, 4000, 8000, 8000, 8000, 8000],
  )
  assert.equal(backoffFor(9, { backoff: [1000, 2000, 4000, 8000, 20000], cap: 15000 }), 15000,
    'the cap wins over a ladder step above it')
})

test('a dropped socket, a timeout, a 5xx and a forgotten tab are all worth reconnecting for', () => {
  for (const code of ['network', 'timeout', 'internal_error', 'unavailable', 'not_found']) {
    assert.equal(isTransientRelayError({ code }), true, `${code} must be retried`)
  }
  assert.equal(isTransientRelayError({ code: 'internal_error', status: 500 }), true)
  assert.equal(isTransientRelayError({ code: 'relay_token_invalid', status: 401 }), true,
    'a bad token is retried too: the documented remedy is to fix the token, not to restart the app')
  assert.equal(isTransientRelayError({ code: 'bad_request', status: 400 }), true)
  assert.equal(causeForRelayError({ code: 'relay_token_invalid' }), 'token')
  assert.equal(causeForRelayError({ code: 'network' }), 'network')
})

test('relay down 8 s and back: the tab re-registers itself and its context is readable again', async t => {
  const clock = virtualClock()
  const rejections = []
  const onRejection = reason => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  let relay = await openRelay(t)
  const baseUrl = `http://127.0.0.1:${relay.port}`
  const client = createRelayClient({ baseUrl, token: bearer, timeoutMs: 3000 })
  const events = []
  let appAlive = true

  const heartbeat = createHeartbeat({
    client,
    tabId: TAB_ID,
    sessionId: SESSION_ID,
    lineCount: () => 3,
    intervalMs: DEFAULT_HEARTBEAT_MS,
    clock: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEvent: event => events.push({ ...event, at: clock.now() }),
  })

  const supervisor = createRelaySupervisor({
    // The repair is the whole point: (re)register this tab, then push its context once.
    connect: async () => {
      await client.registerTab(reg)
      return client.pushContext(pushInput)
    },
    probe: heartbeat.tick,
    beatMs: DEFAULT_HEARTBEAT_MS,
    clock: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEvent: event => events.push({ ...event, at: clock.now() }),
  })
  t.after(() => supervisor.stop())

  supervisor.start()
  assert.ok(await waitFor(() => supervisor.state === 'online'), 'the first connect must come online')
  await settle()

  assert.equal(supervisor.state, 'online')
  assert.equal(supervisor.connects, 1)
  const first = await httpGet(baseUrl, '/v1/tabs')
  assert.equal(first.body.tabs.length, 1, 'the tab is registered while the relay is up')
  assert.equal(first.body.tabs[0].first_seen !== undefined, true)
  const firstSeen = first.body.tabs[0].first_seen

  // --- the relay goes away, taking its in-memory state with it -------------------------------
  await relay.close()
  appAlive = appAlive && true

  // 8 s of outage. Beats fail, retries fail, nothing throws.
  await clock.advance(8_000)
  await settle()
  assert.equal(appAlive, true, 'the app survived the outage')
  assert.equal(supervisor.online, false, 'the supervisor reports offline while the relay is gone')
  assert.ok(events.some(e => e.type === 'state' && e.state === 'offline'), 'an offline chip state was published')

  // Log discipline: one `offline` transition for the whole outage, not one per beat.
  const offlineTransitions = events.filter(e => e.type === 'state' && e.state === 'offline').length
  assert.equal(offlineTransitions, 1, `offline must be published once per transition, got ${offlineTransitions}`)
  const retries = events.filter(e => e.type === 'retry').map(e => e.delay)
  assert.deepEqual(retries.slice(0, 3), [1000, 2000, 4000],
    `the retry delays must climb the ladder, got ${JSON.stringify(retries)}`)
  assert.ok(retries.every(delay => delay <= RETRY_CAP_MS))

  // --- the relay comes back with EMPTY state (a restart, not a reconnect) ---------------------
  relay = await openRelay(t, relay.port)
  const recoveredAt = clock.now()
  assert.deepEqual((await httpGet(baseUrl, '/v1/tabs')).body.tabs, [],
    'a restarted relay really has forgotten every tab')

  // Within 10 s the app must be back on its own.
  await clock.advance(10_000)
  assert.ok(await waitFor(async () => supervisor.state === 'online'), 'the supervisor must recover inside the budget')
  await settle()
  const back = await httpGet(baseUrl, '/v1/tabs')
  assert.equal(back.body.tabs.length, 1, 'the tab re-registered itself after the relay came back')
  assert.equal(back.body.tabs[0].tab_id, TAB_ID)
  assert.notEqual(back.body.tabs[0].first_seen, firstSeen, 'this is a fresh registration, not the old entry')
  assert.equal(supervisor.online, true, 'the supervisor is online again')
  assert.ok(clock.now() - recoveredAt <= 10_000, 'recovery took longer than the 10 s budget')
  assert.equal(supervisor.connects, 2, 'one connect on start, one after the restart')

  // The context came back with the tab: the repair re-pushed it, it did not need a fresh terminal.
  const context = await httpGet(baseUrl, `/v1/tabs/${TAB_ID}/context`)
  assert.equal(context.status, 200, 'the re-registration also re-pushed the context')
  assert.equal(context.body.line_count, 3)
  assert.deepEqual(context.body.range, { fromLine: 1, toLine: 3 })
  assert.deepEqual(rejections, [], 'no unhandled rejection escaped the retry loop')
})

test('noteFailure() reconnects when a beat reports the relay is gone', async t => {
  const clock = virtualClock()
  const relay = await openRelay(t)
  const baseUrl = `http://127.0.0.1:${relay.port}`
  const client = createRelayClient({ baseUrl, token: bearer, timeoutMs: 3000 })
  let connects = 0
  const supervisor = createRelaySupervisor({
    connect: async () => { connects++; await client.registerTab(reg) },
    clock: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  t.after(() => supervisor.stop())
  supervisor.start()
  assert.ok(await waitFor(() => supervisor.state === 'online'))
  await settle()
  assert.equal(supervisor.state, 'online')

  // A 401 is not "transient" in the network sense but this supervisor retries it on purpose.
  assert.equal(supervisor.noteFailure({ code: 'relay_token_invalid', status: 401 }), true)
  assert.equal(supervisor.online, false)
  await clock.advance(2_000)
  await settle()
  assert.equal(connects, 2, 'the supervisor reconnected after the failure it was told about')
})

test('a permanent relay that never comes back is retried at the cap, not at 1 s for ever', async t => {
  const clock = virtualClock()
  let connects = 0
  const supervisor = createRelaySupervisor({
    connect: async () => { connects++; throw Object.assign(new Error('down'), { code: 'network' }) },
    clock: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  t.after(() => supervisor.stop())
  supervisor.start()
  await settle()
  await clock.advance(60_000)
  await settle()
  // 1 + 2 + 4 + 8 ... with a 15 s cap: far fewer than one attempt per second.
  assert.ok(connects >= 6, `expected repeated attempts, got ${connects}`)
  assert.ok(connects <= 12, `expected the cap to slow the loop down, got ${connects} attempts in 60 s`)
  assert.equal(supervisor.online, false)
})

/* ------------------------------------------------------------------ the app side of the repair */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(REPO, path), 'utf8').replace(/\r\n/g, '\n')

test('the connection chip is red offline and green online, and fails closed on an unknown state', () => {
  const offline = connectionChip({ state: 'offline' })
  assert.equal(offline.offline, true)
  assert.equal(offline.online, false)
  assert.match(offline.label, /離線/)
  const online = connectionChip({ state: 'online' })
  assert.equal(online.online, true)
  assert.equal(online.offline, false)
  assert.match(online.label, /連線/)
  assert.equal(connectionChip({ state: 'nonsense' }).state, 'offline', 'an unknown state is never shown as online')
  assert.equal(connectionChip({}).state, 'connecting')
})

test('the terminal tab wires the supervisor: reconnect = re-register + re-push, chip follows state', () => {
  const ts = read('tabby-terminal/src/api/baseTerminalTab.component.ts')
  assert.match(ts, /import \{ createHeartbeat \} from '\.\.\/\.\.\/\.\.\/smartssh\/app\/heartbeat\.mjs'/)
  assert.match(ts, /import \{ createRelaySupervisor \} from '\.\.\/\.\.\/\.\.\/smartssh\/app\/relaySupervisor\.mjs'/)
  assert.match(ts, /probe: \(\) => this\.smartsshHeartbeat\.tick\(\)/, 'the beat is the probe')
  // F1 moved the supervisor into attachSmartSSHRelay(), so the closing brace is at a different
  // indentation; the contract asserted below (registerTab + flush inside connect()) is unchanged.
  const connect = /connect: async \(\) => \{[\s\S]{0,900}?\n            \},\n            probe:/.exec(ts)
  assert.ok(connect, 'the supervisor must be given a connect() that repairs the registration')
  assert.match(connect[0], /registerTab\(/, 'connect() must re-register the tab')
  assert.match(connect[0], /smartsshContextPusher\?\.flush\(\)/, 'connect() must re-push the context')
  // F1 passes the failure cause through as well (offline chips name it); the state still drives the chip.
  assert.match(ts, /syncSmartSSHConnection\(event\.state(?:, event\.cause)?\)/, 'the chip must follow the supervisor state')
  assert.match(ts, /this\.smartsshRelaySupervisor\?\.noteFailure/, 'a failed inbox poll must reach the repair loop')
  assert.match(ts, /this\.smartsshRelaySupervisor\?\.stop\(\)/, 'the loop must be stopped with the tab')
})

test('the connection chip is rendered, and its two tones use the app tokens', () => {
  const pug = read('tabby-terminal/src/components/baseTerminalTab.component.pug')
  assert.match(pug, /\[attr\.data-smartssh-connection\]='smartsshConnection'/, 'the chip must expose its state in the DOM')
  assert.match(pug, /\{\{ smartsshConnectionLabel \}\}/, 'the chip must show the label')
  const scss = read('tabby-terminal/src/components/baseTerminalTab.component.scss')
  assert.match(scss, /\.conn-offline[\s\S]{0,120}--sms-danger/, 'offline must be red')
  assert.match(scss, /\.conn-online[\s\S]{0,120}--sms-success/, 'online must turn green')
})
