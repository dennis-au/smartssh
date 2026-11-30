// contract: v59
/**
 * The tab's counters must follow the tab. A relay that keeps the first window it ever saw makes
 * every later `GET /v1/tabs/<id>/context` a lie, and it is exactly what the operator saw: a
 * `line_count` frozen at the initial 34-line snapshot while the terminal kept producing output.
 *
 * The relay half is real (a live server on a temporary port, a fake client speaking HTTP):
 *
 *   A4  three pushes of 34 → 37 → 40 → 43 lines; every `GET context` answers the *newest* window,
 *       and `range.toLine === line_count` for each of them;
 *   B2  five pushes in a row for one tab are all accepted — no `busy`, no `409`, no dropped tab.
 *
 * Mutant that must turn this file RED: keep only the first window (`if (!contexts.has(tab_id)) …`).
 */
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const TOKEN = 'context-counters-test-token'
process.env.RELAY_TOKEN = TOKEN
delete process.env.RELAY_DEV
const { createRelay } = await import('../relay/server.mjs')
const { createStore } = await import('../relay/state.mjs')

const ids = { tab_id: 'tab-counters', session_id: 'session-counters', host: 'orancm01' }

/** A `line_count`-line window, `fromLine` inclusive, exactly as the app sends it. */
function windowOf (lineCount, fromLine = 1) {
  const lines = Array.from({ length: lineCount - fromLine + 1 }, (_, index) => `line ${fromLine + index}`)
  return {
    text: lines.join('\n'),
    line_count: lines.length,
    truncated_lines: 0,
    redacted_segments: 0,
    masks: [],
    severity: 'none',
    range: { fromLine, toLine: lineCount, at: '2026-11-30T00:00:00Z' },
  }
}

async function startRelay (relayModule, t) {
  const server = relayModule.createRelay({ store: relayModule.createStore() })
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
  assert.equal((await request('/v1/tabs', { json: ids })).status, 200, 'tab registration must succeed')
  return { request }
}

/* ---------------------------------------------------------------------- A4 */

test('A4: line_count follows the newest push (34 → 37 → 40 → 43)', async t => {
  const { request } = await startRelay({ createRelay, createStore }, t)

  for (const lineCount of [34, 37, 40, 43]) {
    const pushed = await request('/v1/context.push', { json: { ...ids, ...windowOf(lineCount) } })
    assert.equal(pushed.status, 200, `push of ${lineCount} lines: ${JSON.stringify(pushed.body)}`)
    assert.equal(pushed.body.received.line_count, lineCount)

    const context = await request(`/v1/tabs/${ids.tab_id}/context`, { method: 'GET' })
    assert.equal(context.status, 200)
    assert.equal(context.body.line_count, lineCount, `GET context must report the ${lineCount}-line window`)
    assert.equal(context.body.range.fromLine, 1)
    assert.equal(context.body.range.toLine, lineCount)
    assert.equal(context.body.range.toLine - context.body.range.fromLine + 1, context.body.line_count)
  }
})

test('A4: the window may slide, and the counters describe the window that was sent', async t => {
  const { request } = await startRelay({ createRelay, createStore }, t)
  assert.equal((await request('/v1/context.push', { json: { ...ids, ...windowOf(50) } })).status, 200)
  // A 50-row terminal that scrolled: the same number of rows, a later start line.
  assert.equal((await request('/v1/context.push', { json: { ...ids, ...windowOf(50, 11) } })).status, 200)
  const context = await request(`/v1/tabs/${ids.tab_id}/context`, { method: 'GET' })
  assert.equal(context.body.line_count, 40)
  assert.equal(context.body.range.fromLine, 11)
  assert.equal(context.body.range.toLine, 50)
})

/* ---------------------------------------------------------------------- B2 */

test('B2: five pushes in a row for one tab are all accepted — no busy, no 409', async t => {
  const { request } = await startRelay({ createRelay, createStore }, t)
  for (let attempt = 1; attempt <= 5; attempt++) {
    const pushed = await request('/v1/context.push', { json: { ...ids, ...windowOf(34 + attempt * 3) } })
    assert.equal(pushed.status, 200, `push ${attempt} answered ${pushed.status} ${JSON.stringify(pushed.body)}`)
    assert.notEqual(pushed.body.error, 'busy')
    assert.notEqual(pushed.body.error, 'conflict')
  }
  const tabs = await request('/v1/tabs', { method: 'GET' })
  assert.equal(tabs.status, 200)
  const tab = tabs.body.tabs.find(candidate => candidate.tab_id === ids.tab_id)
  assert.ok(tab, 'the tab must still be registered after five pushes')
})

/* ---------------------------------------------------------------- mutant (d) */

test('mutant (d): a relay that keeps the first window turns A4 red', async t => {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-context-counters-mutant-'))
  for (const dir of ['core', 'relay']) {
    cpSync(new URL(`../${dir}/`, import.meta.url), join(root, dir), { recursive: true })
  }
  const stateFile = join(root, 'relay', 'state.mjs')
  const original = readFileSync(stateFile, 'utf8').replace(/\r\n/g, '\n')
  const mutated = original.replace(
    '      contexts.set(tab_id, { tab_id, session_id, ...kept, at: at ?? new Date(now()).toISOString() })',
    '      if (!contexts.has(tab_id)) contexts.set(tab_id, { tab_id, session_id, ...kept, at: at ?? new Date(now()).toISOString() })')
  assert.notEqual(mutated, original, 'the mutation must change the source')
  writeFileSync(stateFile, mutated)

  const serverFile = join(root, 'relay', 'server.mjs')
  const stateFileMutated = join(root, 'relay', 'state.mjs')
  const mutatedRelay = await import(`${pathToFileURL(serverFile).href}?mutant=1`)
  const mutatedStore = await import(`${pathToFileURL(stateFileMutated).href}?mutant=1`)
  const { request } = await startRelay({ createRelay: mutatedRelay.createRelay, createStore: mutatedStore.createStore }, t)

  assert.equal((await request('/v1/context.push', { json: { ...ids, ...windowOf(34) } })).status, 200)
  assert.equal((await request('/v1/context.push', { json: { ...ids, ...windowOf(43) } })).status, 200)
  const context = await request(`/v1/tabs/${ids.tab_id}/context`, { method: 'GET' })
  assert.equal(context.body.line_count, 34, 'the mutant keeps the first window: A4\'s 43 would fail here')
})
