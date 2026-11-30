// contract: v59
/**
 * Regression t_be4c2c0d, second half — `prompt: null` for ever.
 *
 * The app only learns the prompt terminator from a push *response*, so once the push stopped
 * happening the relay had no prompt to report. This suite pins the detector itself (so a fix that
 * pushes but detects nothing cannot pass) and pins the two things a detector has to get right:
 *
 *   - recognise the four prompt shapes the operator works with (bash/zsh `$`, root `#`,
 *     PowerShell `>`, and a bare terminator line) — pointing at the cursor, which is where the
 *     component samples from;
 *   - never guess: ordinary output (`SMARTSSH_TAB_OK`, `total 12`, an `ssh` banner) is not a
 *     prompt, and a line still being typed is not a prompt either;
 *   - send only the terminator (+ trailing blanks), never the host, the user or the cwd.
 *
 * The relay half is real: `PROMPT_SAMPLE` must accept what the detector produces, because a token
 * the relay refuses turns the whole push into `400 bad_request`.
 *
 * Mutant that must turn this file RED: make `promptSample()` answer `token: null` always.
 */
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { promptSample } from '../core/promptSample.mjs'

const TOKEN = 'prompt-detect-test-token'
process.env.RELAY_TOKEN = TOKEN
delete process.env.RELAY_DEV
const { createRelay } = await import('../relay/server.mjs')
const { createStore } = await import('../relay/state.mjs')

const ids = { tab_id: 'tab-prompt', session_id: 'session-prompt' }

/** A push body the relay accepts, with the window described honestly. */
function pushBody (lines, promptSampleToken) {
  return {
    ...ids,
    host: 'orancm01',
    text: lines.join('\n'),
    line_count: lines.length,
    truncated_lines: 0,
    redacted_segments: 0,
    masks: [],
    severity: 'none',
    range: { fromLine: 1, toLine: lines.length, at: '2026-11-30T00:00:00Z' },
    ...(promptSampleToken === undefined ? {} : { prompt_sample: promptSampleToken }),
  }
}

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
  return { request }
}

/* ------------------------------------------------------------------ detector */

/**
 * The component samples the row the cursor sits on and splits it at the cursor: everything left is
 * `prefix`, everything right is `tail`. These samples are that split, verbatim.
 */
const PROMPTS = [
  { line: '[oracle@orancm01 ~]$', expected: '$', why: 'bash prompt at a remote host' },
  { line: 'root@orancm01:~#', expected: '#', why: 'root prompt' },
  { line: 'PS C:\\Users\\dennis>', expected: '>', why: 'PowerShell prompt' },
  { line: '$', expected: '$', why: 'bare terminator' },
  { line: '#', expected: '#', why: 'bare root terminator' },
]

const NOT_PROMPTS = ['SMARTSSH_TAB_OK', 'total 12', 'Last login: Mon Nov 30 09:00:00 2026 from 10.0.0.5', '']

test('recognises every prompt shape the operator works with', () => {
  for (const sample of PROMPTS) {
    const reading = promptSample({ prefix: sample.line, tail: '', altScreen: false, selection: false, scrolled: false })
    assert.equal(reading.token, sample.expected, `${sample.why}: ${JSON.stringify(sample.line)}`)
    assert.equal(reading.reason, 'ok')
  }
})

test('the cursor may sit after the prompt\'s trailing blanks', () => {
  for (const sample of PROMPTS.slice(0, 3)) {
    const reading = promptSample({ prefix: sample.line + '  ', tail: '', altScreen: false, selection: false, scrolled: false })
    assert.ok(reading.token, `${sample.why}: trailing blanks must not hide the prompt`)
    assert.equal(reading.token.trim(), sample.expected)
  }
})

test('plain output is never mistaken for a prompt', () => {
  for (const line of NOT_PROMPTS) {
    assert.equal(promptSample({ prefix: line, tail: '', altScreen: false, selection: false, scrolled: false }).token, null,
      `must not report a prompt for ${JSON.stringify(line)}`)
  }
})

test('a line still being typed, an alt screen or a scrolled view reports no prompt', () => {
  assert.equal(promptSample({ prefix: 'root@orancm01:~#', tail: 'sudo ', altScreen: false }).token, null, 'typed input')
  assert.equal(promptSample({ prefix: 'root@orancm01:~#', tail: '', altScreen: true }).token, null, 'alt screen')
  assert.equal(promptSample({ prefix: 'root@orancm01:~#', tail: '', scrolled: true }).token, null, 'scrolled')
  assert.equal(promptSample({ prefix: '', tail: '' }).token, null, 'empty row')
})

test('the learned token is the terminator only — no user, host or cwd', () => {
  const reading = promptSample({ prefix: '[oracle@orancm01 ~]$', tail: '' })
  assert.equal(reading.token, '$')
  assert.doesNotMatch(reading.token, /orancm01|oracle|~|\[|\]/)
})

/* --------------------------------------------------------------------- relay */

test('the relay accepts the detected token and reports it back as the tab prompt', async t => {
  const { request } = await startRelay(t)
  assert.equal((await request('/v1/tabs', { json: { ...ids, host: 'orancm01' } })).status, 200)

  const first = await request('/v1/context.push', { json: pushBody(['$ echo SMARTSSH_TAB_OK', 'SMARTSSH_TAB_OK', '$'], '$') })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.deepEqual(first.body.prompt, { token: '$', trusted: false, samples: 1 })

  const second = await request('/v1/context.push', { json: pushBody(['$ hostname', 'orancm01', '$'], '$') })
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.deepEqual(second.body.prompt, { token: '$', trusted: true, samples: 2 }, 'a second agreeing sample is trusted')

  const inbox = await request(`/v1/inbox/${ids.tab_id}`, { method: 'GET' })
  assert.equal(inbox.status, 200)
  assert.deepEqual(inbox.body.prompt, { token: '$', trusted: true, samples: 2 }, 'the inbox is what the app polls')
})

test('every detector token survives the relay\'s own validation', async t => {
  const { request } = await startRelay(t)
  assert.equal((await request('/v1/tabs', { json: { ...ids, host: 'orancm01' } })).status, 200)
  for (const sample of PROMPTS) {
    const reading = promptSample({ prefix: sample.line, tail: '' })
    const response = await request('/v1/context.push', { json: pushBody(['output'], reading.token) })
    assert.equal(response.status, 200, `relay refused ${JSON.stringify(reading.token)}: ${JSON.stringify(response.body)}`)
    assert.equal(response.body.prompt.token.trim(), sample.expected)
  }
})

test('a push without a fresh sample keeps the prompt the tab already proved', async t => {
  const { request } = await startRelay(t)
  assert.equal((await request('/v1/tabs', { json: { ...ids, host: 'orancm01' } })).status, 200)
  await request('/v1/context.push', { json: pushBody(['output'], '#') })
  const without = await request('/v1/context.push', { json: pushBody(['more output']) })
  assert.equal(without.status, 200)
  assert.equal(without.body.prompt.token, '#', 'a counters-only push must not erase a proven prompt')
})

/* ---------------------------------------------------------------- mutant (c) */

test('mutant (c): a detector that always answers null turns the suite red', async () => {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-prompt-detect-mutant-'))
  cpSync(new URL('../core/', import.meta.url), join(root, 'core'), { recursive: true })
  const moduleFile = join(root, 'core', 'promptSample.mjs')
  const original = readFileSync(moduleFile, 'utf8').replace(/\r\n/g, '\n')
  const mutated = original.replace(
    'export function promptSample (reading = {}) {',
    'export function promptSample (reading = {}) {\n  return { token: null, reason: \'mutant\' }')
  assert.notEqual(mutated, original, 'the mutation must change the source')
  writeFileSync(moduleFile, mutated)

  const mutatedModule = await import(`${pathToFileURL(moduleFile).href}?mutant=1`)
  assert.equal(mutatedModule.promptSample({ prefix: '[oracle@orancm01 ~]$', tail: '' }).token, null,
    'the mutant must be in effect')
  for (const sample of PROMPTS) {
    assert.notEqual(mutatedModule.promptSample({ prefix: sample.line, tail: '' }).token, sample.expected,
      'the original assertions above would fail against this mutant')
  }
})
