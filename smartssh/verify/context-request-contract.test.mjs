// contract: v59
/**
 * `POST /v1/context.request` — the document and the relay must describe the same body.
 *
 * The operator tried `{tab_id, want_text}`, `{tab, want_text}`, `{session_id, want_text}` and
 * `{tab_id}` against v1.0.255 and every one of them answered `400 bad_request`, while
 * `relay-contract.md` never said `session_id` was required. A request shape nobody can derive from
 * the contract is a route that does not exist in practice: the "ask the tab to push a fresh window"
 * path was unusable even though the tab was registered and polling.
 *
 * This suite reads the contract and drives the server with it:
 *
 *   1. the required/optional fields are parsed out of the markdown table, not hand-written here;
 *   2. the body the document describes is sent to a real relay and must answer
 *      `200 {request_id, expires_at, want_text}` — the card's four failing shapes are exercised;
 *   3. a body that cannot name a tab stays `400 bad_request`, so "documented" never means "accept
 *      anything";
 *   4. the documented request actually works: after it, the tab's inbox carries one
 *      `context_request` and the tab pushes a fresh window for it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import test from 'node:test'

const TOKEN = 'context-request-contract-token'
process.env.RELAY_TOKEN = TOKEN
delete process.env.RELAY_DEV
const { createRelay } = await import('../relay/server.mjs')
const { createStore } = await import('../relay/state.mjs')

const contract = readFileSync(new URL('../relay-contract.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const ids = { tab_id: 'tab-request', session_id: 'session-request', host: 'orancm01' }

/** The `### POST /v1/context.request` section, up to the next markdown heading. */
function section (heading) {
  const start = contract.indexOf(heading)
  assert.notEqual(start, -1, `relay-contract.md must document ${heading}`)
  const rest = contract.slice(start + heading.length)
  const end = rest.search(/\n#{2,3} /)
  return end === -1 ? rest : rest.slice(0, end)
}

/** Field rows of the first markdown table in the section: `{field, type, required, notes}`. */
function fieldTable (text) {
  const rows = [...text.matchAll(/^\|\s*`([^`]+)`\s*\|([^|]*)\|([^|]*)\|([^|]*)\|\s*$/gm)]
  return rows.map(row => ({
    field: row[1].trim(),
    type: row[2].trim(),
    required: row[3].trim().toLowerCase() === 'yes',
    notes: row[4].trim(),
  }))
}

/** The ```json body example the section shows, parsed. */
function documentedBody (text) {
  const block = /```json\n([\s\S]*?)```/.exec(text)?.[1]
  assert.ok(block, 'the section must show the request body in a ```json block')
  return JSON.parse(block)
}

const SECTION = section('### `POST /v1/context.request`')
const FIELDS = fieldTable(SECTION)
const EXAMPLE = documentedBody(SECTION)

async function startRelay (t, store = createStore()) {
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const request = async (path, { method = 'POST', json } = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await request('/v1/tabs', { json: ids })).status, 200)
  return { request }
}

/* ------------------------------------------------ the document names the body */

test('the contract states which fields a context request requires', () => {
  assert.ok(FIELDS.length >= 2, 'the section must carry a field table')
  const byName = Object.fromEntries(FIELDS.map(field => [field.field, field]))
  assert.ok(byName.tab_id, 'the table must document `tab_id`')
  assert.equal(byName.tab_id.required, true, '`tab_id` is how a request names its tab')
  if (byName.session_id) {
    assert.equal(byName.session_id.required, false,
      '`session_id` must be optional: the operator\'s `{tab_id, want_text}` shape has to work')
  }
  assert.deepEqual(Object.keys(EXAMPLE).sort(), ['tab_id', 'want_text'],
    'the example body must be the minimal shape that works, not a shape the relay refuses')
  assert.equal(typeof EXAMPLE.tab_id, 'string')
})

/* --------------------------------------- every shape the card tried, resolved */

test('the documented body answers 200 {request_id, expires_at, want_text}', async t => {
  const { request } = await startRelay(t)
  const documented = { ...EXAMPLE, tab_id: ids.tab_id }
  const response = await request('/v1/context.request', { json: documented })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(typeof response.body.request_id, 'string')
  assert.ok(response.body.request_id.length > 0)
  assert.equal(typeof response.body.expires_at, 'number')
  assert.ok(response.body.expires_at > Date.now())
  assert.equal(response.body.want_text, false)
})

test('the four bodies the operator tried: {tab_id, want_text} and {tab_id} work; a tabless body does not', async t => {
  const { request } = await startRelay(t)

  for (const body of [{ tab_id: ids.tab_id, want_text: true }, { tab_id: ids.tab_id }]) {
    const response = await request('/v1/context.request', { json: body })
    assert.equal(response.status, 200, `${JSON.stringify(body)} answered ${response.status} ${JSON.stringify(response.body)}`)
    assert.equal(response.body.want_text, body.want_text === true)
  }

  // Naming the tab is the point of the route: neither an alias nor a session alone may identify it.
  for (const body of [{ tab: ids.tab_id, want_text: true }, { session_id: ids.session_id, want_text: true }, {}]) {
    const response = await request('/v1/context.request', { json: body })
    assert.equal(response.status, 400, `${JSON.stringify(body)} must still be refused`)
    assert.equal(response.body.error, 'bad_request')
  }
})

test('a request the relay accepted actually reaches the tab, and the tab can answer it', async t => {
  const { request } = await startRelay(t)
  const created = await request('/v1/context.request', { json: { tab_id: ids.tab_id } })
  assert.equal(created.status, 200)

  const inbox = await request(`/v1/inbox/${ids.tab_id}`, { method: 'GET' })
  assert.equal(inbox.status, 200)
  assert.equal(inbox.body.items.length, 1)
  assert.equal(inbox.body.items[0].kind, 'context_request')
  assert.equal(inbox.body.items[0].request_id, created.body.request_id)

  const lines = ['$ echo SMARTSSH_TAB_OK', 'SMARTSSH_TAB_OK', '$']
  const pushed = await request('/v1/context.push', {
    json: {
      ...ids, text: lines.join('\n'), line_count: 3, truncated_lines: 0, redacted_segments: 0,
      masks: [], severity: 'none', range: { fromLine: 1, toLine: 3, at: '2026-11-30T00:00:00Z' },
    },
  })
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body))
  const context = await request(`/v1/tabs/${ids.tab_id}/context`, { method: 'GET' })
  assert.equal(context.status, 200)
  assert.equal(context.body.line_count, 3, 'the answer to the request is visible on the tab')
})

test('with text retention off the request still works and keeps the v2 body', async t => {
  const { request } = await startRelay(t, createStore({ textRetention: false }))
  const response = await request('/v1/context.request', { json: { tab_id: ids.tab_id } })
  assert.equal(response.status, 200)
  assert.deepEqual(Object.keys(response.body).sort(), ['expires_at', 'request_id'],
    'the v2 kill switch must not grow a new field')
})
