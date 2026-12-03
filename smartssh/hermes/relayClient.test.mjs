// contract: v58
// relayClient.test.mjs — the Hermes-side client against a REAL relay (createRelay on 127.0.0.1),
// covering list / read / propose / reject / dispatch / expiry / wrong token / timeout.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createStore } from '../relay/state.mjs'
import { createRelayClient, RelayError, CONTEXT_TEXT_UNAVAILABLE, RETENTION_NOTICE } from './relayClient.mjs'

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
      headers: { Authorization: 'Bea' + 'rer ' + token, 'Content-Type': 'application/json' },
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, body: await response.json() }
  }
}

/**
 * A deliberately dumb relay: the test decides what each path answers, and every request is
 * recorded. Used to stand in for a contract v2 relay (no v3 route) and for the exact refusals a
 * v3 relay can produce, without hand-building relay state.
 */
async function startStub (route) {
  const seen = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const entry = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams) }
    seen.push(entry)
    req.resume()
    const answer = route(entry, seen) ?? { status: 404, body: { error: 'not_found' } }
    res.writeHead(answer.status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(answer.body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    async close () {
      await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    },
  }
}

/** The whole contract v3 consent chain: request with want_text, then a push that names it. */
async function consentedPush (request, { tab_id = 'tab-1', session_id = 'sess-1', text = `echo hi\n${CANARY}` } = {}) {
  const queued = await request('/v1/context.request', { json: { tab_id, session_id, want_text: true } })
  assert.equal(queued.status, 200)
  assert.equal(queued.body.want_text, true)
  const pushed = await request('/v1/context.push', {
    json: {
      tab_id, session_id, text, line_count: text.split('\n').length, truncated_lines: 0,
      redacted_segments: 0, masks: [], severity: 'none',
      range: { fromLine: 1, toLine: text.split('\n').length },
      retain_text: true, request_id: queued.body.request_id,
    },
  })
  assert.equal(pushed.status, 200)
  return pushed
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

test('a proposal aimed at a dropped tab is retargeted or refused, never silently stored', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    await register(request, 'tab-dead', 'dead.lan', 'sess-dead')
    // The app instance behind `tab-dead` stopped beating 61 s ago: the relay's next prune drops it.
    relay.store.tabs.get('tab-dead').last_seen = Date.now() - 61_000

    // Exactly one tab online: the proposal is addressed to it, and the caller is told.
    const retargeted = await client.createProposal({
      tabId: 'tab-dead', sessionId: 'sess-dead', command: 'uptime', risk: 'read',
    })
    assert.equal(retargeted.tab_id, 'tab-1')
    assert.equal(retargeted.retargeted_from, 'tab-dead')
    assert.equal(retargeted.session_id, 'sess-1', 'the live session must survive the retarget')
    assert.match(retargeted.warnings.join(' '), /tab_retargeted/)
    assert.equal(relay.store.proposals.get(retargeted.proposal_id).tab_id, 'tab-1')

    // No tab online: a 404 that names the situation, and nothing stored.
    relay.store.tabs.clear()
    const stored = relay.store.proposals.size
    const error = await expectCode(() => client.createProposal({
      tabId: 'tab-dead', sessionId: 'sess-dead', command: 'uptime', risk: 'read',
    }), 'tab_offline')
    assert.deepEqual(error.online_tabs, [])
    assert.match(error.hint, /no tab is online/)
    assert.equal(relay.store.proposals.size, stored, 'a refused proposal must not be stored')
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

test('include=text is the only path that carries text, delivers once and carries the notice', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    const pushed = await consentedPush(request)
    assert.equal(pushed.body.retained?.text, true)
    // The push response itself never echoes the window.
    assert.equal(JSON.stringify(pushed.body).includes(CANARY), false)

    // A default read is counters only: no text, and it must not spend the consent.
    const plain = await client.getContext('tab-1')
    assert.equal(plain.terminal_text, null)
    assert.equal(plain.terminal_text_unavailable, CONTEXT_TEXT_UNAVAILABLE)
    assert.equal(JSON.stringify(plain).includes(CANARY), false)

    // A wrong session_id is a 404 on the relay: honest null, and it does not burn the window.
    const wrongSession = await client.getContext('tab-1', { includeText: true, sessionId: 'not-sess-1' })
    assert.equal(wrongSession.terminal_text, null)
    assert.equal(typeof wrongSession.terminal_text_unavailable, 'string')
    assert.equal(JSON.stringify(wrongSession).includes(CANARY), false)

    // The consent read delivers the text exactly once, with the fixed notice. session_id is derived
    // from listTabs() when the caller omits it.
    const delivered = await client.getContext('tab-1', { includeText: true })
    assert.equal(delivered.text_state, 'delivered')
    assert.equal(typeof delivered.burned_at, 'number')
    assert.equal(delivered.terminal_text, `echo hi\n${CANARY}`)
    assert.equal(delivered.retention_notice, RETENTION_NOTICE)
    assert.equal(delivered.terminal_text_unavailable, undefined)

    // Read-once: the same read is a typed 410, and the default read can never see it afterwards.
    await expectCode(() => client.getContext('tab-1', { includeText: true, sessionId: 'sess-1' }), 'context_text_burned')
    const after = await client.getContext('tab-1')
    assert.equal(after.terminal_text, null)
    assert.equal(JSON.stringify(after).includes(CANARY), false)
  } finally {
    await relay.close()
  }
})

test('default getContext never asks the relay for text or a session', async () => {
  const stub = await startStub(() => ({ status: 200, body: { tab_id: 'tab-1', line_count: 1, severity: 'none' } }))
  const client = createRelayClient({ relayUrl: stub.url, token: TOKEN, profile: 'work' })
  try {
    const result = await client.getContext('tab-1')
    assert.equal(stub.seen.length, 1)
    assert.equal(stub.seen[0].path, '/v1/tabs/tab-1/context')
    assert.deepEqual(stub.seen[0].query, {}, 'a default read must not opt into text')
    assert.equal(result.terminal_text, null)
    assert.equal(result.terminal_text_unavailable, CONTEXT_TEXT_UNAVAILABLE)
    assert.equal(result.text_state, undefined)
  } finally {
    await stub.close()
  }
})

test('a contract v2 relay ignores include=text: null + a reason, never a throw and never fake text', async () => {
  const tab = { tab_id: 'tab-1', session_id: 'sess-1', host: 'pi-code.lan', first_seen: 1, last_seen: 2, prompt: null }
  const stub = await startStub(entry => entry.path === '/v1/tabs'
    ? { status: 200, body: { tabs: [tab] } }
    : {
        status: 200,
        body: {
          tab_id: 'tab-1', session_id: 'sess-1', line_count: 2, truncated_lines: 0, redacted_segments: 0,
          severity: 'none', range: { fromLine: 1, toLine: 2 }, at: '2026-11-29T00:00:00.000Z',
        },
      })
  const client = createRelayClient({ relayUrl: stub.url, token: TOKEN, profile: 'work' })
  try {
    const result = await client.getContext('tab-1', { includeText: true })
    assert.equal(result.terminal_text, null)
    assert.equal(typeof result.terminal_text_unavailable, 'string')
    assert.match(result.terminal_text_unavailable, /include=text/)
    assert.equal(result.text_state, undefined, 'no fabricated text_state from a v2 relay')
    assert.equal(result.retention_notice, undefined)
    assert.equal(result.line_count, 2, 'the counters a v2 relay does have must survive')
    const asked = stub.seen.find(entry => entry.path === '/v1/tabs/tab-1/context')
    assert.equal(asked.query.include, 'text')
    assert.equal(asked.query.session_id, 'sess-1')
  } finally {
    await stub.close()
  }
})

test('include=text on a relay with no v3 route (404) degrades instead of throwing', async () => {
  const stub = await startStub(() => ({ status: 404, body: { error: 'not_found' } }))
  const client = createRelayClient({ relayUrl: stub.url, token: TOKEN, profile: 'work' })
  try {
    const result = await client.getContext('tab-1', { includeText: true, sessionId: 'sess-1' })
    assert.equal(result.terminal_text, null)
    assert.equal(typeof result.terminal_text_unavailable, 'string')
    assert.match(result.terminal_text_unavailable, /include=text/)
  } finally {
    await stub.close()
  }
})

test('each contract v3 refusal keeps its own code instead of collapsing into a generic one', async () => {
  const cases = [
    [410, 'context_text_burned'],
    [410, 'context_text_expired'],
    [409, 'context_text_declined'],
    [409, 'retain_not_requested'],
  ]
  for (const [status, code] of cases) {
    const stub = await startStub(() => ({ status, body: { error: code } }))
    const client = createRelayClient({ relayUrl: stub.url, token: TOKEN, profile: 'work' })
    try {
      const error = await expectCode(() => client.getContext('tab-1', { includeText: true, sessionId: 'sess-1' }), code)
      assert.equal(error.status, status)
      assert.equal(error.relayCode, code)
    } finally {
      await stub.close()
    }
  }
})

test('the real relay maps an expired window and a human decline to their own codes', async () => {
  const clock = { t: 1_000_000 }
  const relay = await startRelay(createStore({ now: () => clock.t }))
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    await consentedPush(request)
    clock.t += 120_001
    const expired = await expectCode(
      () => client.getContext('tab-1', { includeText: true, sessionId: 'sess-1' }), 'context_text_expired')
    assert.match(expired.message, /120 s/)

    // The relay now drops a tab that has not beaten for 60 s (relay-ledger-prune.test.mjs), so a
    // 120 s clock jump is a dead tab: re-register it, exactly as the app's heartbeat repair does,
    // before asking it for another window. This fixture is about text expiry, not tab liveness.
    await register(request)

    // A second consent, this time declined by the human: 409 with its own code, and no text kept.
    const queued = await request('/v1/context.request', { json: { tab_id: 'tab-1', session_id: 'sess-1', want_text: true } })
    const declinedPush = await request('/v1/context.push', {
      json: {
        tab_id: 'tab-1', session_id: 'sess-1', text: 'x', line_count: 1, truncated_lines: 0,
        redacted_segments: 0, masks: [], severity: 'none', range: { fromLine: 1, toLine: 1 },
        declined: true, request_id: queued.body.request_id,
      },
    })
    assert.equal(declinedPush.status, 200)
    assert.deepEqual(declinedPush.body.retained, { text: false, reason: 'declined' })
    await expectCode(
      () => client.getContext('tab-1', { includeText: true, sessionId: 'sess-1' }), 'context_text_declined')
  } finally {
    await relay.close()
  }
})

test('include=text without a usable session_id is an honest session_id_missing', async () => {
  const stub = await startStub(entry => entry.path === '/v1/tabs'
    ? { status: 200, body: { tabs: [{ tab_id: 'tab-1', session_id: '', host: 'pi-code.lan' }] } }
    : { status: 200, body: {} })
  const client = createRelayClient({ relayUrl: stub.url, token: TOKEN, profile: 'work' })
  try {
    const error = await expectCode(() => client.getContext('tab-1', { includeText: true }), 'session_id_missing')
    assert.match(error.message, /session_id/)
    assert.equal(stub.seen.some(entry => entry.query.include === 'text'), false,
      'no text read may be attempted without a session')
  } finally {
    await stub.close()
  }
})

test('requestContext() wantText asks for human consent and says a decline is possible', async () => {
  const relay = await startRelay()
  const request = raw(relay.url)
  const client = createRelayClient({ relayUrl: relay.url, token: TOKEN, profile: 'work' })
  try {
    await register(request)
    const queued = await client.requestContext({ tabId: 'tab-1', wantText: true })
    assert.equal(queued.want_text, true)
    assert.match(queued.note, /human/i)
    assert.match(queued.note, /declined/)
    const inbox = await request('/v1/inbox/tab-1', { method: 'GET' })
    assert.deepEqual(inbox.body.items, [{ kind: 'context_request', request_id: queued.request_id, want_text: true }])

    // Without want_text the request stays a counters-only request: no text, same inbox shape.
    const plain = await client.requestContext({ tabId: 'tab-1' })
    assert.equal(plain.want_text, false)
    assert.match(plain.note, /counters only/)
    const inbox2 = await request('/v1/inbox/tab-1', { method: 'GET' })
    assert.deepEqual(inbox2.body.items, [{ kind: 'context_request', request_id: plain.request_id }])
  } finally {
    await relay.close()
  }
})
