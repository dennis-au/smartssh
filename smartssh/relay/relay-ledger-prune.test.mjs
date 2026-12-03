// contract: v60
// relay-ledger-prune.test.mjs — a dead tab must not swallow a proposal.
//
// The failure this file pins down (real machine, 2026-12-04): the relay's tab ledger still held
// `5f04bb36…`, a tab whose app instance no longer existed. `POST /v1/proposal` for that id answered
// 200, the store kept the proposal, and no app ever polled that tab again — the proposal bar never
// appeared. The only cure was restarting the relay, which empties the in-memory store.
//
// The contract this file now guards:
//   * a tab whose `last_seen` is older than 60 s is stale; a 30 s sweep drops it and writes one
//     structured line (tab_id / reason / age_ms) — never a token;
//   * `POST /v1/proposal` and `POST /v1/context.request` prune first, then answer honestly for a
//     target that is not online: the single online tab receives it (200 + hint + retargeted_from),
//     otherwise 404 `tab_offline` + hint. Never a silent 200 for an id nobody will poll;
//   * a live tab is untouched by its dead neighbour.
// Mutant: removing the periodic sweep makes the same scenario go red (child process, both ways).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createStore } from './state.mjs'

const bearer = randomUUID()
process.env.RELAY_TOKEN = bearer
delete process.env.RELAY_DEV
const { createRelay } = await import('./server.mjs')

/** The contract's numbers: 60 s of silence is dead, the relay looks every 30 s. */
const STALE_MS = 60_000
const SWEEP_MS = 30_000
const BEAT_MS = 4000

const DEAD = { tab_id: 'tab-dead', session_id: 'sess-dead', host: 'dead.test' }
const LIVE = { tab_id: 'tab-live', session_id: 'sess-live', host: 'live.test' }

/**
 * Virtual clock + virtual timer queue, the same shape heartbeat-idle.test.mjs uses: 100 s of
 * `last_seen` history costs milliseconds of real time while every timestamp the relay records is
 * a real 100 s apart. Without it the sweep could only be tested by sleeping.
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
  const lines = []
  const store = createStore({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    log: line => lines.push(line),
  })
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()))
    server.closeAllConnections()
  }))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const request = async (path, { method = 'POST', json, headers } = {}) => {
    const response = await fetch(baseUrl + path, {
      method,
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...headers },
    })
    return { status: response.status, body: await response.json() }
  }
  const register = tab => request('/v1/tabs', { json: tab })
  const beat = tab => request(`/v1/tabs/${tab.tab_id}/heartbeat`, { json: {} })
  const tabs = async () => (await request('/v1/tabs', { method: 'GET' })).body.tabs
  const pause = async (tab, ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += BEAT_MS) {
      await clock.advance(BEAT_MS)
      if (tab) await beat(tab)
      await settle()
    }
  }
  return { clock, lines, store, request, register, beat, tabs, pause }
}

/** The push the app sends: only the counters matter here; `prompt_sample` plants prompt history. */
const push = {
  tab_id: DEAD.tab_id, session_id: DEAD.session_id, text: 'one', line_count: 1, truncated_lines: 0,
  redacted_segments: 0, masks: [], severity: 'none', range: { fromLine: 1, toLine: 1 }, prompt_sample: '> ',
}

const pruneLines = lines => lines.map(line => JSON.parse(line))
  .filter(entry => entry.evt === 'relay.tab.pruned')

test('a tab that stops beating is pruned by the sweep, with one structured line and its age', async t => {
  const { store, request, register, beat, tabs, pause, lines, clock } = await start(t)
  assert.equal((await register(DEAD)).status, 200)
  assert.equal((await register(LIVE)).status, 200)
  // Prompt history + a retained-text declaration belong to the dead tab and must not outlive it.
  assert.equal((await request('/v1/context.push', { json: push })).status, 200)
  assert.ok(store.promptLedger.has(DEAD.tab_id), 'the fixture must plant prompt history')
  const registeredAt = clock.now()

  // 25 beats of life for the neighbour, none for the dead tab: 100 s of ledger history.
  await pause(LIVE, 100_000)

  assert.equal(store.tabs.has(DEAD.tab_id), false, 'a tab silent for 100 s must be gone')
  assert.equal(store.tabs.has(LIVE.tab_id), true, 'the beating tab must still be there')
  assert.equal(store.promptLedger.has(DEAD.tab_id), false, 'pruning must drop its prompt history')
  assert.deepEqual((await tabs()).map(tab => tab.tab_id), [LIVE.tab_id],
    'the listing must not offer the dead tab')

  const pruned = pruneLines(lines)
  assert.equal(pruned.length, 1, `expected exactly one prune line, got ${JSON.stringify(lines)}`)
  const [entry] = pruned
  assert.equal(entry.tab_id, DEAD.tab_id)
  assert.equal(entry.reason, 'stale')
  assert.ok(Number.isSafeInteger(entry.age_ms) && entry.age_ms >= STALE_MS,
    `age_ms must be at least the stale window, got ${entry.age_ms}`)
  assert.equal(entry.age_ms, entry.pruned_at - entry.last_seen, 'age must be measured from last_seen')
  // The 30 s sweep cannot prune before 60 s, and must have done it before the next stale window.
  assert.ok(entry.pruned_at - registeredAt > STALE_MS, 'a beat window shorter than 60 s is not stale')
  assert.ok(entry.pruned_at - registeredAt <= STALE_MS + SWEEP_MS,
    `pruned at ${entry.pruned_at - registeredAt} ms after registration; the sweep must catch it within 30 s`)
  assert.ok(!lines.join('\n').includes(bearer), 'the structured line must never carry the token')
})

test('with no tab online, a proposal for the pruned id is 404 + hint and stores nothing', async t => {
  const { store, request, register, pause } = await start(t)
  assert.equal((await register(DEAD)).status, 200)
  await pause(null, 100_000) // nothing beats: the relay has no tab at all after the sweep
  assert.equal(store.tabs.size, 0)

  const proposal = await request('/v1/proposal',
    { json: { ...DEAD, risk: 'read', command: 'echo hello' } })
  assert.equal(proposal.status, 404, `expected 404, got ${proposal.status} ${JSON.stringify(proposal.body)}`)
  assert.equal(proposal.body.error, 'tab_offline')
  assert.equal(proposal.body.tab_id, DEAD.tab_id)
  assert.equal(typeof proposal.body.hint, 'string')
  assert.match(proposal.body.hint, /tab-dead/)
  assert.match(proposal.body.hint, /NOT queued/)
  assert.equal(Object.hasOwn(proposal.body, 'proposal_id'), false, 'a refused proposal has no id')
  assert.equal(store.proposals.size, 0, 'the refusal must not leave a proposal behind')

  const asked = await request('/v1/context.request', { json: { ...DEAD, want_text: false } })
  assert.equal(asked.status, 404)
  assert.equal(asked.body.error, 'tab_offline')
  assert.equal(typeof asked.body.hint, 'string')
  const inbox = await request(`/v1/inbox/${DEAD.tab_id}`, { method: 'GET' })
  assert.deepEqual(inbox.body.items, [], 'no context request may be queued for the dead tab')
})

test('the single online tab receives a proposal addressed to the pruned id, and it dispatches', async t => {
  const { store, request, register, tabs, pause } = await start(t)
  assert.equal((await register(DEAD)).status, 200)
  assert.equal((await register(LIVE)).status, 200)
  await pause(LIVE, 100_000)
  assert.equal(store.tabs.has(DEAD.tab_id), false)

  const created = await request('/v1/proposal', { json: { ...DEAD, risk: 'read', command: 'echo hello' } })
  assert.equal(created.status, 200, `got ${created.status} ${JSON.stringify(created.body)}`)
  assert.equal(created.body.tab_id, LIVE.tab_id, 'the only online tab must receive it')
  assert.equal(created.body.session_id, LIVE.session_id, 'the retarget must carry the live session')
  assert.equal(created.body.retargeted_from, DEAD.tab_id)
  assert.equal(typeof created.body.hint, 'string')
  assert.match(created.body.hint, /only online tab/)
  assert.equal(store.proposals.get(created.body.proposal_id).tab_id, LIVE.tab_id)

  // The app that owns the live tab polls its own inbox: that is where the proposal has to be.
  const live = await request(`/v1/inbox/${LIVE.tab_id}`, { method: 'GET' })
  assert.deepEqual(live.body.items, [{ kind: 'proposal', proposal_id: created.body.proposal_id,
    command: 'echo hello', risk: 'read', why: '' }], 'the live tab must be handed the retargeted proposal')
  const dead = await request(`/v1/inbox/${DEAD.tab_id}`, { method: 'GET' })
  assert.deepEqual(dead.body.items, [], 'nothing may be parked on the dead id')

  // The retargeted target is coherent: the live tab can dispatch what it was given.
  const dispatch = await request('/v1/command.dispatch', {
    json: { tab_id: LIVE.tab_id, session_id: LIVE.session_id, proposal_id: created.body.proposal_id,
      command_id: 'cmd-1' },
    headers: { 'Idempotency-Key': 'cmd-1' },
  })
  assert.equal(dispatch.status, 200, `dispatch answered ${dispatch.status} ${JSON.stringify(dispatch.body)}`)
  assert.equal(dispatch.body.status, 'executing')

  // The same rule holds for a context request.
  const asked = await request('/v1/context.request', { json: { ...DEAD, want_text: true } })
  assert.equal(asked.status, 200)
  assert.equal(asked.body.tab_id, LIVE.tab_id)
  assert.equal(asked.body.retargeted_from, DEAD.tab_id)
  assert.equal(typeof asked.body.hint, 'string')
  const after = await request(`/v1/inbox/${LIVE.tab_id}`, { method: 'GET' })
  assert.deepEqual(after.body.items.map(item => item.kind), ['context_request'])
})

test('an unknown id while a tab is online is a 404 that names the online tab, never a retarget', async t => {
  const { request, register, beat } = await start(t)
  assert.equal((await register(LIVE)).status, 200)
  assert.equal((await beat(LIVE)).status, 200)
  const proposal = await request('/v1/proposal',
    { json: { tab_id: 'tab-typo', session_id: 'sess-typo', risk: 'read', command: 'echo hello' } })
  assert.equal(proposal.status, 404)
  assert.equal(proposal.body.error, 'tab_offline')
  assert.deepEqual(proposal.body.online_tabs, [LIVE.tab_id])
  assert.match(proposal.body.hint, /not registered/)
})

test('a live tab is untouched by a dead neighbour: same body shape, same ledger entry', async t => {
  const { store, request, register, tabs, pause } = await start(t)
  assert.equal((await register(DEAD)).status, 200)
  assert.equal((await register(LIVE)).status, 200)
  await pause(LIVE, 100_000)

  // Exactly the legacy proposal body: no hint, no retargeted_from, no extra tab fields.
  const proposal = await request('/v1/proposal', { json: { ...LIVE, risk: 'read', command: 'uptime' } })
  assert.equal(proposal.status, 200)
  assert.deepEqual(Object.keys(proposal.body).sort(), ['expires_at', 'proposal_id', 'risk'])
  // Exactly the legacy context-request body (contract v3 adds want_text when retention is on).
  const asked = await request('/v1/context.request', { json: { ...LIVE, want_text: false } })
  assert.equal(asked.status, 200)
  assert.deepEqual(Object.keys(asked.body).sort(), ['expires_at', 'request_id', 'want_text'])

  const listed = await tabs()
  assert.deepEqual(listed.map(tab => tab.tab_id), [LIVE.tab_id])
  assert.equal(listed[0].host, LIVE.host)
  assert.ok(listed[0].heartbeat_count >= 2, 'its beats are still its own')
  assert.equal(store.proposals.get(proposal.body.proposal_id).tab_id, LIVE.tab_id)
})

/* ------------------------------------------------------------------ mutant */

/**
 * The sweep is the only thing that drops a tab nobody is talking to, so deleting it must redden the
 * scenario rather than merely changing a log line. The scenario runs in a child process because ESM
 * caches modules by URL: the pristine copy runs first (control — the assertion must pass there), then
 * the mutated copy must fail with the sweep assertion.
 */
const scenario = `import assert from 'node:assert/strict'
import { createStore } from './state.mjs'

let now = 1_000_000
const timers = []
let seq = 0
const setTimer = (handler, ms) => { const id = ++seq; timers.push({ id, due: now + ms, handler }); return id }
const clearTimer = id => { const i = timers.findIndex(entry => entry.id === id); if (i >= 0) timers.splice(i, 1) }
const store = createStore({ now: () => now, setTimer, clearTimer, log: () => {} })
store.registerTab({ tab_id: 'tab-dead', session_id: 'sess-dead', host: 'dead.test' })
// 100 s of silence, driven through the store's own timer queue.
const target = now + 100_000
while (now < target) {
  now = Math.min(target, timers.reduce((min, entry) => (entry.due < min ? entry.due : min), target))
  timers.sort((a, b) => a.due - b.due || a.id - b.id)
  while (timers.length && timers[0].due <= now) {
    const entry = timers.shift()
    await entry.handler()
  }
  now = Math.min(target, now + 1000)
  await new Promise(resolve => setTimeout(resolve, 0))
}
assert.equal(store.tabs.size, 0, 'a tab silent for 100 s must have been pruned by the periodic sweep')
console.log('SCENARIO_PASS')
`

test('mutant: removing the periodic sweep makes the prune scenario red (control run is green)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-ledger-prune-mutant-'))
  for (const dir of ['core', 'relay']) {
    cpSync(new URL(`../${dir}/`, import.meta.url), join(root, dir), { recursive: true })
  }
  const scenarioPath = join(root, 'relay', 'prune-scenario.mjs')
  writeFileSync(scenarioPath, scenario)
  const run = () => new Promise(resolvePromise => {
    const child = spawn(process.execPath, [scenarioPath], { cwd: root })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    child.on('close', code => resolvePromise({ code, output }))
  })

  const control = await run()
  assert.equal(control.code, 0, `the scenario must pass on the shipped store: ${control.output}`)
  assert.match(control.output, /SCENARIO_PASS/)

  const stateFile = join(root, 'relay', 'state.mjs')
  const original = readFileSync(stateFile, 'utf8').replace(/\r\n/g, '\n')
  const mutated = original.replace('  if (sweep) scheduleSweep()\n', '')
  assert.notEqual(mutated, original, 'the mutation must actually change the source')
  writeFileSync(stateFile, mutated)

  const mutant = await run()
  assert.notEqual(mutant.code, 0, 'without the sweep the scenario must fail')
  assert.match(mutant.output, /must have been pruned/, `expected the sweep assertion to fail: ${mutant.output}`)
})
