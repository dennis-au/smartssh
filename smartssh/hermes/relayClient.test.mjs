// contract: v58
// relayClient.test.mjs — the Hermes-side client against a REAL relay (createRelay on 127.0.0.1),
// covering list / read / propose / reject / dispatch / expiry / wrong token / timeout.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createStore } from '../relay/state.mjs'
import { createRelayClient, RelayError, CONTEXT_TEXT_UNAVAILABLE } from './relayClient.mjs'

const TOKEN = 'hermes-client-test-token'
const CANARY = 'CANARY-TERMINAL-TEXT-NEVER-STORED'
process.env.RELAY_TOKEN = TOKEN
delete process.env.RELAY_DEV
const { createRelay } = await import('../relay/server.mjs')

async function startRelay (store = createStore()) {
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    store,
    url: `http://127.0.0.1:${server.address().port}`,
    async close () {
      await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    },
  }
}

function raw (url, token = TOKEN) {
  return async (path, { method = 'POST', json } = {}) => {
    const response = await fetch(url + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, body: await response.json() }
  }
}

const register = (request, tab_id = 'tab-1', host = 'pi-code.lan', session_id = 'sess-1') =>
  request('/v1/tabs', { json: { tab_id, session_id, host } })

const push = (request, tab_id = 'tab-1', session_id = 'sess-1') => request('/v1/context.push', {
  json: {
    tab_id, session_id, text: `echo hi\n${CANARY}`, line_count: 2, truncated_lines: 7,
    redacted_segments: 0, masks: [], severity: 'none', range: { fromLine: 8, toLine: 9 },
    prompt_sample: '> ',
  },
})

function expectCode (fn, code, extra = () => {}) {
  try {
    const result = fn()
    if (result && typeof result.then === 'function') {
      return result.then(
        () => assert.fail(`expected ${code}`),
        error => {
          assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
          assert.ok(error.message.length > 10, 'readable message expected')
          extra(error)
          return error
        },
      )
    }
    assert.fail(`expected ${code}`)
  } catch (error) {
    if (error?.code === 'ERR_ASSERTION') throw error
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
    assert.ok(error.message.length > 10, 'readable message expected')
    extra(error)
    return Promise.resolve(error)
  }
}

test('listTabs() returns what the app registered, and nothing else', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    assert.deepEqual(await client.listTabs(), { tabs: [], count: 0 })
    assert.equal((await register(request)).status, 200)
    const listed = await client.listTabs()
    assert.equal(listed.count, 1)
    assert.equal(listed.tabs[0].tab_id, 'tab-1')
    assert.equal(listed.tabs[0].session_id, 'sess-1')
    assert.equal(listed.tabs[0].host, 'pi-code.lan')
  } finally {
    await relay.close()
  }
})

test('getContext() returns counters and says plainly that the text is not there', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    assert.equal((await push(request)).status, 200)
    const context = await client.getContext('tab-1')
    assert.equal(context.tab_id, 'tab-1')
    assert.equal(context.line_count, 2)
    assert.equal(context.truncated_lines, 7)
    assert.equal(context.severity, 'none')
    assert.equal(context.terminal_text, null)
    assert.equal(context.terminal_text_unavailable, CONTEXT_TEXT_UNAVAILABLE)
    // The pushed window text never reaches a client: prove it by scanning the whole response.
    assert.equal(JSON.stringify(context).includes(CANARY), false)
    assert.equal(JSON.stringify(context).includes('echo hi'), false)
  } finally {
    await relay.close()
  }
})

test('reading an unknown tab is a readable 404, not a crash', async () => {
  const relay = await startRelay()
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    const error = await expectCode(() => client.getContext('ghost-tab'), 'relay_not_found')
    assert.match(error.message, /in memory/i)
  } finally {
    await relay.close()
  }
})

test('requestContext() queues a context request the app will see in its inbox', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    const queued = await client.requestContext({ tabId: 'tab-1' })
    assert.equal(typeof queued.request_id, 'string')
    assert.ok(queued.expires_at > 0)
    const inbox = await request('/v1/inbox/tab-1', { method: 'GET' })
    assert.equal(inbox.status, 200)
    assert.deepEqual(inbox.body.items, [{ kind: 'context_request', request_id: queued.request_id }])
  } finally {
    await relay.close()
  }
})

test('createProposal() refuses to invent a risk tier, and derives the session from the tab', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    const missing = await expectCode(() => client.createProposal({ tabId: 'tab-1', command: 'uptime' }), 'risk_required')
    assert.match(missing.message, /read.*write.*danger/s)
    assert.equal(relay.store.proposals.size, 0, 'a refused proposal must not reach the relay')

    const proposal = await client.createProposal({ tabId: 'tab-1', command: 'uptime', risk: 'read', why: 'check load' })
    assert.equal(proposal.session_id, 'sess-1')
    assert.equal(proposal.risk, 'read')
    assert.equal(proposal.confirm_expected, undefined)

    const tooLong = await expectCode(
      () => client.createProposal({ tabId: 'tab-1', command: 'x'.repeat(4097), risk: 'read' }), 'command_too_long')
    assert.match(tooLong.message, /4096/)

    const ttl = await client.createProposal({ tabId: 'tab-1', command: 'uptime', risk: 'read', ttlSeconds: 30 })
    assert.match(ttl.warnings.join(' '), /relay_ttl_is_fixed/)
  } finally {
    await relay.close()
  }
})

test('propose -> reject is a stored fact, and a rejected proposal can never be dispatched', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    const proposal = await client.createProposal({ tabId: 'tab-1', command: 'rm -rf /tmp/x', risk: 'write' })
    assert.equal((await client.getProposal(proposal.proposal_id)).status, 'proposed')

    const rejected = await client.reject(proposal.proposal_id, 'not on this host')
    assert.equal(rejected.status, 'rejected')
    assert.equal(rejected.reason, 'not on this host')
    const state = await client.getProposal(proposal.proposal_id)
    assert.equal(state.status, 'rejected')
    assert.equal(state.rejection_reason, 'not on this host')

    // Idempotent rejection keeps the first rejected_at.
    assert.equal((await client.reject(proposal.proposal_id, 'second reason')).rejected_at, rejected.rejected_at)

    const dispatch = await expectCode(() => client.dispatch({
      proposalId: proposal.proposal_id, commandId: 'cmd-1', tabId: 'tab-1', sessionId: 'sess-1',
    }), 'stale_approval')
    assert.match(dispatch.message, /rejected/)
    assert.equal(relay.store.dispatchCount, 0)

    await expectCode(() => client.reject(proposal.proposal_id, ''), 'reason_missing')
  } finally {
    await relay.close()
  }
})

test('dispatch() is idempotent under one key, and a danger proposal needs the server code', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)

    const readOnly = await client.createProposal({ tabId: 'tab-1', command: 'uptime', risk: 'read' })
    const first = await client.dispatch({
      proposalId: readOnly.proposal_id, commandId: 'cmd-read-1', tabId: 'tab-1', sessionId: 'sess-1',
    })
    assert.equal(first.replay, false)
    assert.equal(first.execution.status, 'executing')
    const again = await client.dispatch({
      proposalId: readOnly.proposal_id, commandId: 'cmd-read-1', tabId: 'tab-1', sessionId: 'sess-1',
    })
    assert.equal(again.replay, true)
    assert.equal(relay.store.dispatchCount, 1, 'a replay must not execute twice')
    await expectCode(() => client.dispatch({
      proposalId: readOnly.proposal_id, commandId: 'cmd-read-2', tabId: 'tab-1', sessionId: 'sess-1',
    }), 'stale_approval')

    const danger = await client.createProposal({ tabId: 'tab-1', command: 'systemctl restart sshd', risk: 'danger' })
    assert.match(danger.confirm_expected, /^\d{4}$/)
    const wrong = danger.confirm_expected === '0000' ? '1111' : '0000'
    const mismatch = await expectCode(() => client.dispatch({
      proposalId: danger.proposal_id, commandId: 'cmd-danger-1', tabId: 'tab-1', sessionId: 'sess-1', confirm: wrong,
    }), 'confirm_mismatch')
    assert.equal(mismatch.attempts_left, 2)
    const ok = await client.dispatch({
      proposalId: danger.proposal_id, commandId: 'cmd-danger-2', tabId: 'tab-1', sessionId: 'sess-1',
      confirm: danger.confirm_expected,
    })
    assert.equal(ok.execution.status, 'executing')

    await expectCode(() => client.dispatch({
      proposalId: danger.proposal_id, commandId: '', tabId: 'tab-1', sessionId: 'sess-1',
    }), 'command_id_missing')
  } finally {
    await relay.close()
  }
})

test('an expired proposal reports proposal_expired on read and on dispatch', async () => {
  const clock = { t: 1_000_000 }
  const relay = await startRelay(createStore({ now: () => clock.t }))
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    const proposal = await client.createProposal({ tabId: 'tab-1', command: 'uptime', risk: 'read' })
    assert.equal(await client.getProposal(proposal.proposal_id).then(body => body.status), 'proposed')
    clock.t += 120_001
    const read = await expectCode(() => client.getProposal(proposal.proposal_id), 'proposal_expired')
    assert.match(read.message, /120 s/)
    await expectCode(() => client.dispatch({
      proposalId: proposal.proposal_id, commandId: 'cmd-late', tabId: 'tab-1', sessionId: 'sess-1',
    }), 'proposal_expired')
    await expectCode(() => client.reject(proposal.proposal_id, 'too late'), 'proposal_expired')
  } finally {
    await relay.close()
  }
})

test('a wrong token is a readable 401 that mutates nothing', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const good = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  const bad = createRelayClient({ relayUrl: relay.url, token: 'not-the-token', profile: 'work' })
  try {
    await register(request)
    const proposal = await good.createProposal({ tabId: 'tab-1', command: 'uptime', risk: 'read' })

    const error = await expectCode(() => bad.listTabs(), 'relay_token_rejected')
    assert.match(error.message, /401 token_invalid/)
    assert.equal(error.message.includes('not-the-token'), false, 'the message must not echo the token')
    assert.equal(error.message.includes(TOKEN), false)

    // The 401 was rejected before anything ran: the proposal is untouched.
    assert.equal((await good.getProposal(proposal.proposal_id)).status, 'proposed')
  } finally {
    await relay.close()
  }
})

test('a missing token is refused before any request is sent', async () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; throw new Error('should not be called') }
  expectCode(() => createRelayClient({ relayUrl: 'http://127.0.0.1:1', token: '', profile: 'work', fetchImpl }), 'token_missing')
  expectCode(() => createRelayClient({ relayUrl: 'http://127.0.0.1:1', token: 'tok en', profile: 'work', fetchImpl }), 'token_malformed')
  expectCode(() => createRelayClient({ relayUrl: '', token: 'tok', profile: 'work', fetchImpl }), 'relay_url_missing')
  assert.equal(calls, 0)
})

test('a hung relay becomes relay_timeout and a dead port becomes relay_unreachable', async () => {
  const hung = createServer((req, res) => { req.resume() /* never answer */ })
  hung.listen(0, '127.0.0.1')
  await once(hung, 'listening')
  const hungUrl = `http://127.0.0.1:${hung.address().port}`
  try {
    const client = createRelayClient({ relayUrl: hungUrl, token: TOKEN, profile: 'work', timeoutMs: 120 })
    const error = await expectCode(() => client.listTabs(), 'relay_timeout')
    assert.match(error.message, /120 ms/)
  } finally {
    await new Promise(resolve => { hung.close(() => resolve()); hung.closeAllConnections?.() })
  }

  const dead = createRelayClient({ relayUrl: 'http://127.0.0.1:1', token: TOKEN, profile: 'work', timeoutMs: 500 })
  const unreachable = await expectCode(() => dead.listTabs(), 'relay_unreachable')
  assert.match(unreachable.message, /serveRelay\.mjs/)
})

test('describe() is safe to log: no token, no header', () => {
  const client = createRelayClient({ relayUrl: 'http://127.0.0.1:8787/', token: TOKEN, profile: 'designer' })
  const described = client.describe()
  assert.equal(described.profile, 'designer')
  assert.equal(described.relay_url, 'http://127.0.0.1:8787')
  assert.equal(described.token_present, true)
  assert.equal(JSON.stringify(described).includes(TOKEN), false)
  assert.equal(JSON.stringify(described).includes('Bearer'), false)
})
