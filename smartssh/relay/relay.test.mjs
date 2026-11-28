import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { redact } from '../core/redact.mjs'
import { createStore } from './state.mjs'

const TOKEN = 'relay-http-test-token'
process.env.RELAY_TOKEN = TOKEN
delete process.env.RELAY_DEV
const { createRelay } = await import('./server.mjs')

const CONTEXT = '/v1/context.push'
const PROPOSAL = '/v1/proposal'
const DISPATCH = '/v1/command.dispatch'
const ids = { tab_id: 'tab-1', session_id: 'session-1' }
const canary = 'CANARY-not-for-storage'
const push = { ...ids, host: 'example.test', cwd: '/', exit_code: 0, invisible_escalation: 0,
  text: `echo hi\n${canary}`, line_count: 2, truncated_lines: 30, redacted_segments: 0,
  masks: [], severity: 'none', range: { fromLine: 31, toLine: 32, at: '2026-11-26T14:21:00Z' } }
const kept = { line_count: 2, truncated_lines: 30, redacted_segments: 0, severity: 'none', range: { fromLine: 31, toLine: 32 } }

function client (port) {
  return async (path, { method = 'POST', json, raw, headers, signal = AbortSignal.timeout(5000) } = {}) => {
    const requestHeaders = new Headers({ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' })
    for (const [name, value] of Object.entries(headers ?? {})) {
      if (value === undefined) requestHeaders.delete(name)
      else requestHeaders.set(name, value)
    }
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: requestHeaders, body: raw ?? JSON.stringify(json), signal,
    })
    return { status: response.status, body: await response.json(), headers: response.headers }
  }
}

async function start (t, store = createStore()) {
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  return { request: client(server.address().port), store }
}

function expectError (response, status, code, fields = {}) {
  assert.equal(response.status, status)
  assert.equal(typeof response.body.message, 'string')
  assert.ok(response.body.message.length > 0)
  assert.deepEqual(response.body, { error: code, message: response.body.message, ...fields })
}
const expectDead = response => expectError(response, 410, 'proposal_dead', { attempts_left: 0 })
const expectMismatch = (response, attempts_left) => expectError(response, 422, 'confirm_mismatch', { attempts_left })

function propose (request, risk = 'read', extras = {}) {
  return request(PROPOSAL, { json: { ...ids, risk, command: 'echo hello', ...extras } })
}
async function create (request, risk, extras) {
  const response = await propose(request, risk, extras)
  assert.equal(response.status, 200)
  return response.body
}
function dispatch (request, proposal_id, key, extra = {}, headers = {}) {
  return request(DISPATCH, { json: { ...ids, proposal_id, command_id: key, ...extra }, headers: { 'Idempotency-Key': key, ...headers } })
}
const lookup = (request, id) => request(`${PROPOSAL}/${id}`, { method: 'GET' })
const reject = (request, id, json = { reason: 'user_rejected', ts: 100 }) => request(`${PROPOSAL}/${id}/reject`, { json })
const wrongCode = expected => expected === '0000' ? '0001' : '0000'
function expectReplay (response, command_id) {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Idempotent-Replay'), 'true')
  assert.deepEqual(response.body, { status: 'executing', command_id, replay: true })
}

test('context push requires the configured token and retains only metadata', async t => {
  const { request, store } = await start(t)
  for (const Authorization of [undefined, 'Bearer wrong']) {
    expectError(await request(CONTEXT, { json: push, headers: { Authorization } }), 401, 'token_invalid')
  }
  assert.equal(store.contexts.size, 0)
  const { status, body } = await request(CONTEXT, { json: push })
  assert.equal(status, 200)
  assert.deepEqual(body, { session_id: ids.session_id, received: { ...kept, server_dropped_lines: 0 }, warnings: [] })
  assert.deepEqual([...store.contexts.values()], [{ ...ids, ...kept, at: push.range.at }])
})

test('context push rejects inconsistent text counts and ranges, even for oversized windows', async t => {
  const { request, store } = await start(t)
  for (const changes of [{ text: undefined }, { line_count: 201, range: { fromLine: 31, toLine: 231 } },
    { range: { fromLine: 1, toLine: 3 } }, { text: 'x\ny\n' }, { range: { fromLine: 0, toLine: 1 } }]) {
    expectError(await request(CONTEXT, { json: { ...push, ...changes } }), 400, 'bad_request')
  }
  assert.equal(store.contexts.size, 0)
})

test('context push rejects segment count mismatches and negative truncation counts', async t => {
  const { request } = await start(t)
  for (const changes of [{ redacted_segments: 1 }, { masks: undefined }, { truncated_lines: -1 }]) {
    expectError(await request(CONTEXT, { json: { ...push, ...changes } }), 400, 'bad_request')
  }
})

test('only danger proposals disclose a server-generated four-digit challenge', async t => {
  const { request } = await start(t, createStore({ now: () => 100 }))
  for (const risk of ['read', 'write', 'danger']) {
    const body = await create(request, risk, { confirm_expected: 'client-value', attempts: 3, expires_at: 0 })
    const { proposal_id, confirm_expected } = body
    assert.match(proposal_id, /^[0-9a-f-]{36}$/)
    if (risk === 'danger') assert.match(confirm_expected, /^\d{4}$/)
    assert.deepEqual(body, { proposal_id, risk, expires_at: 120100, ...(risk === 'danger' ? { confirm_expected } : {}) })
    const response = await lookup(request, proposal_id)
    assert.equal(response.status, 200)
    assert.deepEqual(response.body, { proposal_id, status: 'proposed', rejection_reason: null, attempts_left: 3, expires_at: 120100 })
  }
  expectError(await propose(request, 'unknown'), 400, 'bad_request')
  for (const command of ['', ' ', 'x'.repeat(4097)]) expectError(await propose(request, 'read', { command }), 400, 'bad_request')
  await create(request, 'read', { command: 'x'.repeat(4096) })
})

test('danger mismatches ignore client attempts: 0 and kill the proposal after three', async t => {
  const { request, store } = await start(t)
  const { proposal_id, confirm_expected } = await create(request, 'danger')
  const send = confirm => dispatch(request, proposal_id, 'same-key', { confirm, attempts: 0 })
  for (const remaining of [2, 1, 0]) expectMismatch(await send(wrongCode(confirm_expected)), remaining)
  expectDead(await send(confirm_expected))
  expectDead(await lookup(request, proposal_id))
  expectDead(await reject(request, proposal_id))
  assert.equal(store.dispatchCount, 0)
})

test('correct danger code with spaces transitions to executing on the first attempt', async t => {
  const { request, store } = await start(t)
  const { proposal_id, confirm_expected } = await create(request, 'danger')
  const { status, body } = await dispatch(request, proposal_id, 'first', { confirm: confirm_expected.split('').join(' ') })
  assert.equal(status, 200)
  assert.ok(Number.isInteger(body.started_at))
  assert.deepEqual(body, { status: 'executing', proposal_id, command_id: 'first', started_at: body.started_at })
  const current = await lookup(request, proposal_id)
  assert.equal(current.body.status, 'executing')
  assert.equal(current.body.attempts_left, 3)
  assert.ok(!Object.hasOwn(current.body, 'confirm_expected'))
  assert.equal(store.dispatchCount, 1)
})

test('same key replays without confirmation and creates only one execution', async t => {
  const { request, store } = await start(t, createStore({ now: () => 100 }))
  const { proposal_id, confirm_expected } = await create(request, 'danger')
  const first = await dispatch(request, proposal_id, 'repeat', { confirm: confirm_expected })
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, { status: 'executing', started_at: 100, proposal_id, command_id: 'repeat' })
  assert.equal(first.headers.get('Idempotent-Replay'), null)
  expectReplay(await dispatch(request, proposal_id, 'repeat'), 'repeat')
  assert.equal(store.dispatchCount, 1)
})

test('a different key after dispatch is stale', async t => {
  const { request, store } = await start(t)
  const { proposal_id } = await create(request)
  assert.equal((await dispatch(request, proposal_id, 'first')).status, 200)
  expectError(await dispatch(request, proposal_id, 'different'), 409, 'stale_approval')
  assert.equal(store.dispatchCount, 1)
})

test('Idempotency-Key header is required; the body cannot supply or override it', async t => {
  const { request } = await start(t)
  const { proposal_id } = await create(request)
  expectError(await dispatch(request, proposal_id, 'key', { idempotency_key: 'key' }, { 'Idempotency-Key': undefined }), 400, 'missing_idempotency_key')
  assert.equal((await dispatch(request, proposal_id, 'key')).status, 200)
  expectReplay(await dispatch(request, proposal_id, 'key', { idempotency_key: 'ignored' }), 'key')
})

test('expired and unknown proposals cannot be dispatched, retrieved or rejected', async t => {
  let clock = 100
  const { request, store } = await start(t, createStore({ now: () => clock }))
  const { proposal_id, expires_at } = await create(request)
  clock = expires_at + 1
  for (const id of [proposal_id, 'not-found']) {
    expectDead(await dispatch(request, id, 'attempt'))
    expectDead(await lookup(request, id))
    expectDead(await reject(request, id))
  }
  assert.equal(store.dispatchCount, 0)
})

test('replay works at the TTL boundary but not after it', async t => {
  let clock = 100
  const { request } = await start(t, createStore({ now: () => clock }))
  const { proposal_id, expires_at } = await create(request)
  const send = () => dispatch(request, proposal_id, 'same')
  assert.equal((await send()).status, 200)
  clock = expires_at
  expectReplay(await send(), 'same')
  clock++
  expectDead(await send())
})

test('proposal lookup reports the declining attempts_left', async t => {
  const { request } = await start(t)
  const { proposal_id, confirm_expected } = await create(request, 'danger')
  for (const remaining of [3, 2, 1]) {
    const response = await lookup(request, proposal_id)
    assert.equal(response.status, 200)
    assert.equal(response.body.attempts_left, remaining)
    if (remaining > 1) expectMismatch(await dispatch(request, proposal_id, 'count', { confirm: wrongCode(confirm_expected) }), remaining - 1)
  }
})

test('without RELAY_DEV the fault and reset endpoints return 404', async t => {
  const { request } = await start(t)
  expectError(await request('/__fault', { raw: '{' }), 404, 'not_found')
  expectError(await request('/__reset'), 404, 'not_found')
})

async function startDev (t) {
  const serverUrl = new URL('./server.mjs', import.meta.url)
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { createRelay } from ${JSON.stringify(serverUrl.href)}
    const server = createRelay()
    server.listen(0, '127.0.0.1', () => process.send(server.address().port))
  `], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: { ...process.env, RELAY_DEV: '1' } })
  const closed = new Promise(resolve => child.once('close', resolve))
  t.after(async () => {
    child.kill()
    await closed
  })
  const [port] = await once(child, 'message', { signal: AbortSignal.timeout(5000) })
  return client(port)
}

async function arm (request, fault) {
  const response = await request('/__fault', { json: fault })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { armed: true })
}

test('a one-shot 500 in a separate dev server only fails the next dispatch', async t => {
  const request = await startDev(t)
  await arm(request, { route: DISPATCH, mode: 'status', status: 500, delay_ms: 0 })
  const { proposal_id } = await create(request)
  const send = () => dispatch(request, proposal_id, 'retry')
  expectError(await send(), 500, 'internal_error')
  assert.equal((await lookup(request, proposal_id)).body.status, 'proposed')
  assert.equal((await send()).status, 200)
})

test('dev timeout never responds and body fault substitutes the configured body', async t => {
  const request = await startDev(t)
  await arm(request, { route: PROPOSAL, mode: 'timeout' })
  await assert.rejects(request(PROPOSAL, { json: {}, signal: AbortSignal.timeout(250) }), { name: 'TimeoutError' })
  const body = { custom: 'response' }
  await arm(request, { route: PROPOSAL, mode: 'body', body, delay_ms: 10 })
  const res = await propose(request)
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, body)
  await create(request)
})

test('reject persists a readable reason and timestamp and prevents dispatch', async t => {
  const { request, store } = await start(t)
  const { proposal_id, expires_at } = await create(request, 'danger')
  expectMismatch(await dispatch(request, proposal_id, 'cmd'), 2)
  const res = await reject(request, proposal_id)
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { proposal_id, status: 'rejected', reason: 'user_rejected', rejected_at: 100, attempts_left: 2 })
  const current = await lookup(request, proposal_id)
  assert.equal(current.status, 200)
  assert.deepEqual(current.body, { proposal_id, status: 'rejected', rejection_reason: 'user_rejected', rejected_at: 100, attempts_left: 2, expires_at })
  expectError(await dispatch(request, proposal_id, 'cmd'), 409, 'stale_approval')
  assert.equal(store.dispatchCount, 0)
})

test('double rejection returns the first reason and timestamp', async t => {
  const { request } = await start(t)
  const { proposal_id } = await create(request)
  const first = await reject(request, proposal_id)
  const second = await reject(request, proposal_id, { reason: 'different', ts: 101 })
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.deepEqual(second.body, first.body)
})

test('cannot reject an already dispatched proposal', async t => {
  const { request } = await start(t)
  const { proposal_id } = await create(request)
  assert.equal((await dispatch(request, proposal_id, 'cmd')).status, 200)
  expectError(await reject(request, proposal_id), 410, 'proposal_done')
  assert.equal((await lookup(request, proposal_id)).body.status, 'executing')
})

test('a 401 dispatch leaves the proposal proposed and attempts and executions untouched', async t => {
  const { request, store } = await start(t)
  const { proposal_id } = await create(request)
  expectError(await dispatch(request, proposal_id, 'cmd', {}, { Authorization: 'Bearer wrong' }), 401, 'token_invalid')
  const { body } = await lookup(request, proposal_id)
  assert.equal(body.status, 'proposed')
  assert.equal(body.attempts_left, 3)
  assert.equal(store.dispatchCount, 0)
})

test('auth precedes body parsing even for malformed JSON', async t => {
  const { request } = await start(t)
  for (const Authorization of [undefined, 'Bearer wrong']) {
    expectError(await request(DISPATCH, { raw: '{', headers: { Authorization } }), 401, 'token_invalid')
  }
  expectError(await request(DISPATCH, { raw: '{' }), 400, 'bad_request')
})

// ── v3 retention fixtures ────────────────────────────────────────────────────────────────────
// Built with the same redactor the app uses: what the app pushes is *already* redacted, and the
// relay must still re-run the redactor itself (mutant (b) below turns that into a red test).
const planted = {
  openai: 'sk-CANARYliveCANARYnotarealkey01',
  aws: 'AKIAZZCANARY1234567',
  password: 'CANARY-hunter2',
  pem: 'CANARYPEMBODY0001',
}
const BENIGN = 'BENIGN-CANARY-terminal-line'
const rawWindow = [
  'export OPENAI_API_KEY=sk-CANARYliveCANARYnotarealkey01',
  'aws_access_key_id = AKIAZZCANARY1234567',
  'mysql --password=CANARY-hunter2 -h db',
  '-----BEGIN RSA PRIVATE KEY-----',
  'CANARYPEMBODY0001',
  '-----END RSA PRIVATE KEY-----',
  BENIGN,
].join('\n')

/** What the app sends: redact() first, then counters that describe the *redacted* window. */
function appWindow (raw, extra = {}) {
  const { text, masks } = redact(raw)
  const line_count = text.split('\n').length
  return { ...ids, text, line_count, truncated_lines: 0, redacted_segments: masks.length, masks,
    severity: 'none', range: { fromLine: 1, toLine: line_count }, ...extra }
}
const REQUEST = '/v1/context.request'
const counters = (request, tab_id = ids.tab_id) => request(`/v1/tabs/${tab_id}/context`, { method: 'GET' })
// `session_id: null` means "leave the parameter off the URL".
const readText = (request, { tab_id = ids.tab_id, session_id = ids.session_id } = {}) =>
  request(`/v1/tabs/${tab_id}/context?include=text${session_id === null ? '' : `&session_id=${session_id}`}`, { method: 'GET' })
async function consent (request, { tab_id = ids.tab_id, session_id = ids.session_id, want_text = true } = {}) {
  const res = await request(REQUEST, { json: { tab_id, session_id, want_text } })
  assert.equal(res.status, 200)
  return res.body
}
const secretFree = response => Object.values(planted).every(secret => !JSON.stringify(response).includes(secret))

test('only include=text carries pushed text; every other route and error body stays canary-free', async t => {
  const { request } = await start(t)
  const window = appWindow(rawWindow)
  const { request_id } = await consent(request)
  const pushed = await request(CONTEXT, { json: { ...window, retain_text: true, request_id } })
  assert.equal(pushed.status, 200)
  assert.deepEqual(pushed.body.retained, { text: true, text_truncated_lines: 0 })
  const proposal = await create(request)

  const surfaces = {
    'push response': pushed,
    'default GET': await counters(request),
    inbox: await request(`/v1/inbox/${ids.tab_id}`, { method: 'GET' }),
    'proposal GET': await lookup(request, proposal.proposal_id),
    'tabs list': await request('/v1/tabs', { method: 'GET' }),
    '400 bad_request': await request(CONTEXT, { json: { ...window, line_count: 99 } }),
    '401 token_invalid': await request(CONTEXT, { json: window, headers: { Authorization: 'Bearer wrong' } }),
    '404 not_found': await request(`/v1/tabs/${ids.tab_id}/context?include=text`, { method: 'GET' }),
    '409 retain_not_requested': await request(CONTEXT, { json: { ...window, retain_text: true, request_id: 'nope' } }),
    '413 truncation_refused': await request(CONTEXT, { json: { ...window, text: `${'é'.repeat(131072)}a`, line_count: 1, range: { fromLine: 1, toLine: 1 } } }),
    '422 confirm_mismatch': await dispatch(request, (await create(request, 'danger')).proposal_id, 'canary-key', { confirm: 'zzzz' }),
  }
  for (const [name, response] of Object.entries(surfaces)) {
    const wire = JSON.stringify({ status: response.status, body: response.body })
    assert.ok(!wire.includes(BENIGN), `${name} must never carry terminal text`)
    assert.ok(secretFree(response), `${name} must never carry a secret`)
    // The v2 shape itself must not grow a text-shaped key on these routes.
    if (name !== '404 not_found') assert.ok(!Object.hasOwn(response.body, 'terminal_text'), `${name} has no terminal_text`)
  }
  // …and the one route that may: counters + redacted text, never the secret bytes.
  const read = await readText(request)
  assert.equal(read.status, 200)
  assert.equal(read.body.text_state, 'delivered')
  assert.ok(read.body.terminal_text.includes(BENIGN))
  assert.equal(read.body.terminal_text.match(/\*\*\*/gu).length, 4)
  assert.equal(read.headers.get('cache-control'), 'no-store')
  for (const secret of Object.values(planted)) {
    assert.ok(!read.body.terminal_text.includes(secret), `redacted window still holds ${secret}`)
    assert.ok(!JSON.stringify(read.body).includes(secret))
  }
})

test('a consent read delivers the redacted window exactly once and then burns it', async t => {
  const { request, store } = await start(t)
  const window = appWindow(rawWindow)
  const { request_id, expires_at } = await consent(request)
  assert.equal(expires_at - Date.now() > 0, true, 'the consent carries a future TTL')
  const inbox = await request(`/v1/inbox/${ids.tab_id}`, { method: 'GET' })
  assert.deepEqual(inbox.body.items[0], { kind: 'context_request', request_id, want_text: true })

  const pushed = await request(CONTEXT, { json: { ...window, retain_text: true, request_id } })
  assert.equal(pushed.status, 200)
  assert.equal((await counters(request)).body.text_state, 'available')

  const delivered = await readText(request)
  assert.equal(delivered.status, 200)
  assert.deepEqual(Object.keys(delivered.body).sort(), ['at', 'burned_at', 'line_count', 'range', 'redacted_segments',
    'session_id', 'severity', 'tab_id', 'terminal_text', 'text_state', 'truncated_lines'])
  assert.equal(delivered.body.terminal_text, window.text)
  assert.equal(delivered.body.text_state, 'delivered')
  assert.ok(Number.isSafeInteger(delivered.body.burned_at))
  assert.equal(delivered.body.line_count, window.line_count)

  const entry = store.contextText.get(ids.tab_id)
  assert.equal(entry.state, 'burned')
  assert.ok(!Object.hasOwn(entry, 'text'), 'the stored text must be deleted, not merely flagged')
  assert.ok(!JSON.stringify([...store.contextText.values()]).includes(BENIGN))
  expectError(await readText(request), 410, 'context_text_burned')
  assert.equal((await counters(request)).body.text_state, 'burned')
  expectError(await readText(request), 410, 'context_text_burned')
})

test('include=text needs the stored session_id and leaks nothing when it is wrong', async t => {
  const { request } = await start(t)
  const { request_id } = await consent(request)
  assert.equal((await request(CONTEXT, { json: { ...appWindow(rawWindow), retain_text: true, request_id } })).status, 200)
  const missing = await readText(request, { session_id: null })
  const wrong = await readText(request, { session_id: 'session-other' })
  const unknownTab = await readText(request, { tab_id: 'tab-never-pushed' })
  for (const refusal of [missing, wrong, unknownTab]) expectError(refusal, 404, 'not_found')
  assert.deepEqual([missing.body, wrong.body, unknownTab.body], [missing.body, missing.body, missing.body])
  // the failed probes must not have consumed the one read
  assert.equal((await readText(request)).status, 200)
})

test('a tab that never asked for text cannot be read through include=text', async t => {
  const { request, store } = await start(t)
  assert.equal((await request(CONTEXT, { json: push })).status, 200)
  expectError(await readText(request), 404, 'not_found')
  assert.equal(store.contextText.size, 0)
  assert.equal((await counters(request)).body.text_state, 'none')
  // no consent, no retention: the counters are all the relay keeps
  assert.equal((await request(CONTEXT, { json: { ...appWindow(rawWindow) } })).status, 200)
  expectError(await readText(request), 404, 'not_found')
})

test('retention may not be narrowed to a subset of rules', async t => {
  const { request, store } = await start(t)
  const { request_id } = await consent(request)
  const narrow = { ...appWindow(rawWindow), retain_text: true, request_id, enabledRules: ['bearer'] }
  expectError(await request(CONTEXT, { json: narrow }), 400, 'retention_requires_default_rules')
  assert.equal(store.contexts.size, 0, 'a refused retention push records nothing')
  // the refusal did not spend the consent
  const accepted = await request(CONTEXT, { json: { ...appWindow(rawWindow), retain_text: true, request_id } })
  assert.deepEqual(accepted.body.retained, { text: true, text_truncated_lines: 0 })
})

test('retain_text without a live want_text request is refused and stores nothing', async t => {
  const { request, store } = await start(t)
  const window = appWindow(rawWindow)
  const countersOnly = await consent(request, { want_text: false })
  const other = await consent(request, { tab_id: 'tab-2', session_id: 'session-2' })
  const cases = [
    { ...window, retain_text: true },
    { ...window, retain_text: true, request_id: 'never-issued' },
    { ...window, retain_text: true, request_id: countersOnly.request_id },
    { ...window, retain_text: true, request_id: other.request_id },
  ]
  for (const json of cases) expectError(await request(CONTEXT, { json }), 409, 'retain_not_requested')
  assert.equal(store.contextText.size, 0)
  assert.equal(store.contexts.size, 0)
  // a request authorises exactly one push, and declining spends it too
  const { request_id } = await consent(request)
  assert.equal((await request(CONTEXT, { json: { ...window, retain_text: true, request_id } })).status, 200)
  expectError(await request(CONTEXT, { json: { ...window, retain_text: true, request_id } }), 409, 'retain_not_requested')
})

test('the relay re-runs the redactor and refuses to keep a residual secret', async t => {
  const { request, store } = await start(t)
  const { request_id } = await consent(request)
  const raw = { ...push, text: `echo hi\nsk-CANARYliveCANARYnotarealkey01`, line_count: 2,
    range: { fromLine: 1, toLine: 2 } }
  const res = await request(CONTEXT, { json: { ...raw, retain_text: true, request_id } })
  assert.equal(res.status, 200, 'a redaction failure must not fail the push')
  assert.deepEqual(res.body.retained, { text: false, reason: 'redaction_failed' })
  assert.equal(res.body.received.line_count, 2, 'counters are still accepted')
  assert.equal(store.contextText.size, 0)
  expectError(await readText(request), 404, 'not_found')
  assert.deepEqual(store.textAudit.map(record => record.outcome), ['redaction_failed'])
  assert.ok(!JSON.stringify(store.textAudit).includes('sk-CANARY'))
})

test('declining spends the consent, records text_declined and stores nothing', async t => {
  const { request, store } = await start(t)
  const { request_id } = await consent(request)
  const res = await request(CONTEXT, { json: { ...appWindow(rawWindow), request_id, declined: true } })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.retained, { text: false, reason: 'declined' })
  assert.equal(store.contextText.size, 1)
  assert.ok(!Object.hasOwn(store.contextText.get(ids.tab_id), 'text'))
  assert.equal((await counters(request)).body.text_state, 'declined')
  expectError(await readText(request), 409, 'context_text_declined')
  assert.deepEqual(store.textAudit.map(record => record.outcome), ['declined'])
  expectError(await request(CONTEXT, { json: { ...appWindow(rawWindow), request_id, declined: true } }), 409, 'retain_not_requested')
})

test('retained text expires 120 s after it was stored, not before', async t => {
  let clock = 1_000
  const { request, store } = await start(t, createStore({ now: () => clock }))
  const { request_id } = await consent(request)
  assert.equal((await request(CONTEXT, { json: { ...appWindow(rawWindow), retain_text: true, request_id } })).status, 200)
  const expires_at = store.contextText.get(ids.tab_id).expires_at
  assert.equal(expires_at, 1_000 + 120_000)
  clock = expires_at
  assert.equal((await readText(request)).status, 200, 'the TTL boundary is still readable')
  assert.equal((await counters(request)).body.text_state, 'burned')
  // a second window, left alone past its TTL, expires lazily
  const again = await consent(request)
  assert.equal((await request(CONTEXT, { json: { ...appWindow(rawWindow), retain_text: true, request_id: again.request_id } })).status, 200)
  clock = expires_at + 120_001
  expectError(await readText(request), 410, 'context_text_expired')
  assert.equal((await counters(request)).body.text_state, 'expired')
  assert.ok(!Object.hasOwn(store.contextText.get(ids.tab_id), 'text'))
})

test('retention keeps the last 200 lines and at most 32768 UTF-8 bytes on line boundaries', async t => {
  const { request } = await start(t)
  const line = 'x'.repeat(199)
  const big = Array(200).fill(line).join('\n')
  const wide = { ...push, text: big, line_count: 200, range: { fromLine: 1, toLine: 200 } }
  const { request_id } = await consent(request)
  const saved = await request(CONTEXT, { json: { ...wide, retain_text: true, request_id } })
  assert.equal(saved.status, 200)
  const dropped = saved.body.retained.text_truncated_lines
  assert.ok(dropped > 0, 'a 40000-byte window must lose lines')
  const read = await readText(request)
  assert.equal(read.status, 200)
  assert.ok(Buffer.byteLength(read.body.terminal_text, 'utf8') <= 32768)
  const keptLines = read.body.terminal_text.split('\n')
  assert.equal(keptLines.length, read.body.line_count - dropped, 'line count must agree with the counters')
  assert.deepEqual(keptLines, Array(keptLines.length).fill(line), 'cuts happen on line boundaries, from the front')
  assert.equal(read.body.range.toLine - read.body.range.fromLine + 1, read.body.line_count)
  assert.equal(read.body.range.toLine, 200, 'the newest line is always kept')
  // one line larger than the whole budget keeps its tail, cut on a character boundary
  const single = { ...push, text: 'é'.repeat(20_000), line_count: 1, range: { fromLine: 1, toLine: 1 } }
  const next = await consent(request)
  const cut = await request(CONTEXT, { json: { ...single, retain_text: true, request_id: next.request_id } })
  assert.deepEqual(cut.body.retained, { text: true, text_truncated_lines: 0 })
  const tail = await readText(request)
  assert.equal(Buffer.byteLength(tail.body.terminal_text, 'utf8'), 32768)
  assert.equal(tail.body.terminal_text, 'é'.repeat(16_384))
  assert.ok(!tail.body.terminal_text.includes('\ufffd'), 'a byte cut must not split a character')
})

test('a later push invalidates the retained window it did not describe', async t => {
  const { request, store } = await start(t)
  const { request_id } = await consent(request)
  assert.equal((await request(CONTEXT, { json: { ...appWindow(rawWindow), retain_text: true, request_id } })).status, 200)
  assert.equal((await counters(request)).body.text_state, 'available')
  assert.equal((await request(CONTEXT, { json: push })).status, 200)
  assert.equal((await counters(request)).body.text_state, 'none')
  expectError(await readText(request), 404, 'not_found')
  assert.equal(store.contextText.size, 0)
})

test('no logger ever sees terminal text', async t => {
  const seen = []
  const original = {}
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    original[name] = console[name]
    console[name] = (...args) => { seen.push(args.map(String).join(' ')) }
  }
  t.after(() => { for (const [name, fn] of Object.entries(original)) console[name] = fn })
  const { request } = await start(t)
  const { request_id } = await consent(request)
  await request(CONTEXT, { json: { ...appWindow(rawWindow), retain_text: true, request_id } })
  await readText(request)
  await readText(request)
  const logged = seen.join('\n')
  assert.ok(!logged.includes(BENIGN))
  assert.ok(secretFree({ seen }))
})

test('RELAY_TEXT_RETENTION=0 answers byte for byte like contract v2', async t => {
  process.env.RELAY_TEXT_RETENTION = '0'
  let disabled
  try {
    disabled = createStore({ now: () => 100 })
  } finally {
    delete process.env.RELAY_TEXT_RETENTION
  }
  assert.equal(disabled.textRetention, false)
  const { request, store } = await start(t, disabled)
  const requested = await request(REQUEST, { json: { ...ids, want_text: true } })
  assert.deepEqual(requested.body, { request_id: requested.body.request_id, expires_at: 120_100 })
  const inbox = await request(`/v1/inbox/${ids.tab_id}`, { method: 'GET' })
  assert.deepEqual(inbox.body.items, [{ kind: 'context_request', request_id: requested.body.request_id }])
  const pushed = await request(CONTEXT, { json: push })
  assert.deepEqual(pushed.body, { session_id: ids.session_id, received: { ...kept, server_dropped_lines: 0 }, warnings: [] })
  const fetched = await counters(request)
  assert.deepEqual(fetched.body, { ...ids, ...kept, at: push.range.at })
  assert.ok(!Object.hasOwn(fetched.body, 'text_state'))
  const viaText = await readText(request)
  assert.deepEqual(viaText.body, fetched.body, 'include=text is ignored while text retention is off')
  assert.ok(!Object.hasOwn(viaText.body, 'terminal_text'))
  expectError(await request(CONTEXT, { json: { ...push, retain_text: true, request_id: requested.body.request_id } }), 409, 'retain_not_requested')
  assert.equal(store.contextText.size, 0)
})

test('the client cannot add warnings; the relay records even deception severity', async t => {
  const { request } = await start(t)
  const res = await request(CONTEXT, { json: { ...push, severity: 'deception', warnings: [{ code: 'audit_findings' }] } })
  assert.equal(res.status, 200)
  assert.ok(!JSON.stringify(res).includes('audit_findings'))
  assert.equal(res.body.received.severity, 'deception')
  assert.deepEqual(res.body.warnings, [{ code: 'severity_recorded' }])
})

test('server truncation reports its share, cumulative drops and the kept range in both endpoints', async t => {
  const { request } = await start(t)
  const json = { ...push, text: Array(250).fill('line').join('\n'), line_count: 250,
    truncated_lines: 100, range: { fromLine: 101, toLine: 350, at: push.range.at } }
  const res = await request(CONTEXT, { json })
  assert.equal(res.status, 200)
  const { received, warnings } = res.body
  assert.deepEqual(warnings, [{ code: 'server_truncated', dropped_lines: 50 }])
  assert.equal(received.server_dropped_lines, 50)
  assert.equal(received.truncated_lines, json.truncated_lines + received.server_dropped_lines)
  for (const counts of [received, (await request(`/v1/tabs/${ids.tab_id}/context`, { method: 'GET' })).body]) {
    assert.deepEqual(counts.range, { fromLine: 151, toLine: 350 })
    assert.equal(counts.line_count, 200)
    assert.equal(counts.truncated_lines, 150)
    assert.equal(counts.range.toLine - counts.range.fromLine + 1, counts.line_count)
  }
})

test('the byte cap measures UTF-8, accepting exactly 262144 bytes', async t => {
  const { request } = await start(t)
  const json = { ...push, text: 'é'.repeat(131072), line_count: 1, range: { fromLine: 1, toLine: 1 } }
  assert.equal((await request(CONTEXT, { json })).status, 200)
  expectError(await request(CONTEXT, { json: { ...json, text: `${json.text}a` } }), 413, 'truncation_refused')
})

test('four-digit codes never repeat, even when the code space runs out', () => {
  const store = createStore()
  const seen = new Set()
  const proposal = { ...ids, command: 'echo test', risk: 'danger' }
  for (let i = 0; i < 10000; ++i) {
    const { status, body } = store.createProposal(proposal)
    assert.equal(status, 200)
    assert.match(body.confirm_expected, /^\d{4}$/)
    assert.ok(!seen.has(body.confirm_expected))
    seen.add(body.confirm_expected)
  }
  assert.notEqual(store.createProposal(proposal).status, 200)
})
