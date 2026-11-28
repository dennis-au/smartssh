// contract: v59
// relayClient.test.mjs — the app client's contract v3 wire, checked against a recording fetch.
//
// These cases are deliberately server-free. The relay half (state.mjs / routes / canaries) is a
// separate card; here the question is only "what does the app put on the wire, and how does it
// type the relay's refusals". Every body is captured by an injected fetch, so a field the client
// adds or forgets is visible as data instead of inferred from behaviour.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { RELAY_ERROR_CODES, RelayError, createRelayClient } from './relayClient.mjs'

const TOKEN = 'relay-client-test-token'
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE' // test value, not a credential

const LINES = [
  `export AWS_ACCESS_KEY_ID=${AWS_KEY}`,
  'echo hello',
  'echo done',
]

const pushInput = (extra = {}) => ({
  session_id: 'session-1',
  trigger: 'hermes_request',
  tab_id: 'tab-1',
  host: 'host.test',
  lines: LINES,
  range: { fromLine: 1, toLine: LINES.length },
  ...extra,
})

/** Client bound to a fetch that records the wire body and answers with `{status, body}`. */
function recording ({ status = 200, body = { ok: true }, headers = {} } = {}) {
  const sent = []
  const fetchImpl = async (url, options) => {
    sent.push({
      url: String(url),
      method: options.method,
      body: options.body === undefined ? undefined : JSON.parse(options.body),
      headers: options.headers,
    })
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    })
  }
  const client = createRelayClient({
    baseUrl: 'http://127.0.0.1:8787',
    token: TOKEN,
    fetchImpl,
    now: () => 1234,
  })
  return { client, sent }
}

async function assertError (promise) {
  try { await promise } catch (error) { return error }
  throw new Error('expected a rejection')
}

// ---------------------------------------------------------------------------------------------
// pushContext(input, options): the consent fields, and nothing more
// ---------------------------------------------------------------------------------------------

test('retain_text:true sends the request id and never an enabledRules narrowing', async () => {
  const { client, sent } = recording({ body: { retained: { text: true, text_truncated_lines: 0 } } })
  const response = await client.pushContext(
    pushInput({ enabledRules: ['bearer'] }),
    { retain_text: true, request_id: 'req-1' },
  )

  assert.equal(sent.length, 1)
  const body = sent[0].body
  assert.equal(sent[0].url, 'http://127.0.0.1:8787/v1/context.push')
  assert.equal(body.retain_text, true)
  assert.equal(body.request_id, 'req-1')
  assert.equal(Object.hasOwn(body, 'declined'), false, 'an allowance is not a decline')
  assert.equal(Object.hasOwn(body, 'enabledRules'), false)
  assert.equal(JSON.stringify(body).includes('enabledRules'), false,
    'the narrowing request must not reach the relay (it answers 400 retention_requires_default_rules)')
  // Dropping the narrowing runs every rule, so a key that only `known_prefix` masks is still masked.
  assert.equal(JSON.stringify(body).includes(AWS_KEY), false)
  assert.ok(body.text.includes('***'))
  assert.deepEqual(response, { retained: { text: true, text_truncated_lines: 0 } })
})

test('a declined read pushes counters with retain_text:false and declined:true', async () => {
  const { client, sent } = recording({ body: { retained: { text: false, reason: 'declined' } } })
  await client.pushContext(pushInput(), { retain_text: false, request_id: 'req-2', declined: true })

  const body = sent[0].body
  assert.equal(body.retain_text, false)
  assert.equal(body.request_id, 'req-2')
  assert.equal(body.declined, true)
  assert.equal(body.line_count, LINES.length, 'a decline still sends the counters window')
})

test('without options the body is byte-equal v2: no retention keys at all', async () => {
  const { client, sent } = recording({ body: { received: {} } })
  await client.pushContext(pushInput())

  const raw = JSON.stringify(sent[0].body)
  for (const key of ['retain_text', 'request_id', 'declined']) {
    assert.equal(Object.hasOwn(sent[0].body, key), false, `unconsented push must not carry ${key}`)
    assert.equal(raw.includes(`"${key}"`), false)
  }
})

test('retention without its request id, or with both consent flags, is refused before sending', async () => {
  for (const options of [{ retain_text: true }, { retain_text: false, declined: true }, { request_id: '   ', retain_text: true }]) {
    const { client, sent } = recording()
    const error = await assertError(client.pushContext(pushInput(), options))
    assert.ok(error instanceof RelayError)
    assert.equal(error.code, 'bad_request')
    assert.equal(error.relayCode, 'request_id_missing')
    assert.equal(sent.length, 0, 'an unacceptable consent shape never reaches the relay')
  }
  const { client, sent } = recording()
  const error = await assertError(client.pushContext(pushInput(), { retain_text: true, declined: true, request_id: 'req-3' }))
  assert.equal(error.relayCode, 'retain_and_declined')
  assert.equal(sent.length, 0)
})

// ---------------------------------------------------------------------------------------------
// The five v3 refusal codes keep their identity
// ---------------------------------------------------------------------------------------------

test('each v3 refusal code maps to RelayError.code instead of collapsing into bad_request', async () => {
  const cases = [
    [409, 'retain_not_requested'],
    [400, 'retention_requires_default_rules'],
    [409, 'context_text_declined'],
    [410, 'context_text_burned'],
    [410, 'context_text_expired'],
  ]
  for (const [status, code] of cases) {
    assert.ok(RELAY_ERROR_CODES.includes(code), `${code} must be a declared relay error code`)
    // The wire code decides, not the status: burned and expired are both 410.
    const { client } = recording({ status, body: { error: code, message: 'refused' } })
    const error = await assertError(client.getProposal('proposal-1'))
    assert.ok(error instanceof RelayError)
    assert.equal(error.code, code)
    assert.equal(error.relayCode, code)
    assert.equal(error.status, status)
    assert.notEqual(error.code, 'bad_request')
    assert.equal(error.message, `relay request failed: ${code}`)
  }
  // A 410 with no known wire code must not be guessed into one of the two 410 states.
  const { client } = recording({ status: 410, body: { error: 'something_new' } })
  assert.notEqual((await assertError(client.getProposal('proposal-1'))).code, 'context_text_burned')
})

test('a relay error body never reaches the message, so no text can ride out on it', async () => {
  const canary = 'CANARY-RELAY-BODY-TEXT'
  const { client } = recording({ status: 409, body: { error: 'context_text_declined', message: canary } })
  const error = await assertError(client.getProposal('proposal-1'))
  assert.equal(String(error.message).includes(canary), false)
  assert.equal(String(error.stack).includes(canary), false)
})

// ---------------------------------------------------------------------------------------------
// requestContext: want_text is forwarded verbatim, default false
// ---------------------------------------------------------------------------------------------

test('requestContext forwards want_text and defaults it to false', async () => {
  const { client, sent } = recording({ body: { request_id: 'req-9', want_text: true } })
  await client.requestContext({ tabId: 'tab-1', sessionId: 'session-1', wantText: true })
  assert.equal(sent[0].method, 'POST')
  assert.equal(sent[0].url, 'http://127.0.0.1:8787/v1/context.request')
  assert.deepEqual(sent[0].body, { tab_id: 'tab-1', session_id: 'session-1', want_text: true })

  await client.requestContext({ tabId: 'tab-1', sessionId: 'session-1' })
  assert.deepEqual(sent[1].body, { tab_id: 'tab-1', session_id: 'session-1', want_text: false })

  // Only a literal true asks for text; a stray truthy value stays a counters-only request.
  await client.requestContext({ tabId: 'tab-1', sessionId: 'session-1', wantText: 'yes' })
  assert.equal(sent[2].body.want_text, false)
})

test('requestContext requires both identifiers and sends nothing without them', async () => {
  for (const args of [{ tabId: 'tab-1' }, { sessionId: 'session-1' }, { tabId: ' ', sessionId: 'session-1' }]) {
    const { client, sent } = recording()
    await assert.rejects(client.requestContext(args), { code: 'bad_request', relayCode: 'context_request_fields_missing' })
    assert.equal(sent.length, 0)
  }
})
