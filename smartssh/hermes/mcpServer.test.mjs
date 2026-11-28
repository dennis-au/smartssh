// contract: v58
// mcpServer.test.mjs — the stdio MCP surface Hermes actually talks to: handshake, tool catalog, and
// every tool call driven over real JSON-RPC frames against a real relay on loopback.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createStore } from '../relay/state.mjs'
import { TOOL_NAMES } from './tools.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, 'mcpServer.mjs')
const TOKEN = 'hermes-mcp-test-token'
const CANARY = 'CANARY-MCP-TERMINAL-TEXT'
process.env.RELAY_TOKEN = TOKEN
delete process.env.RELAY_DEV
const { createRelay } = await import('../relay/server.mjs')

async function startRelay () {
  const server = createRelay({ store: createStore() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close () {
      await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    },
  }
}

/** Config dir with one good profile, one wrong-token profile. Both files are 0600. */
function makeProfileDir (relayUrl) {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-hermes-mcp-'))
  mkdirSync(join(dir, 'profiles'), { recursive: true })
  const write = (path, body) => { writeFileSync(path, body, { mode: 0o600 }); chmodSync(path, 0o600) }
  write(join(dir, 'profiles', 'work.json'), JSON.stringify({ relay_url: relayUrl, token_file: 'work.token' }))
  write(join(dir, 'profiles', 'work.token'), TOKEN)
  write(join(dir, 'profiles', 'stale.json'), JSON.stringify({ relay_url: relayUrl, token_file: 'stale.token' }))
  write(join(dir, 'profiles', 'stale.token'), 'wrong-token-value')
  return dir
}

async function startServer (configDir) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: join(HERE, '..', '..'),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SMARTSSH_CONFIG_DIR: configDir, RELAY_TOKEN: '' },
  })
  const pending = new Map()
  const frames = []
  let nextId = 1
  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.trim()) return
    const frame = JSON.parse(line)
    frames.push(frame)
    const waiter = frame.id === undefined || frame.id === null ? null : pending.get(frame.id)
    if (waiter) { pending.delete(frame.id); waiter(frame) }
  })
  const stderr = []
  createInterface({ input: child.stderr }).on('line', line => stderr.push(line))
  child.on('exit', code => {
    for (const waiter of pending.values()) waiter({ __exit: code })
    pending.clear()
  })

  function send (message) {
    child.stdin.write(JSON.stringify(message) + '\n')
  }
  function call (method, params) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${method} within 5000 ms (stderr: ${stderr.join(' | ')})`)), 5000)
      pending.set(id, frame => { clearTimeout(timer); resolve(frame) })
      send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }
  async function toolCall (name, args) {
    const frame = await call('tools/call', { name, arguments: args })
    const text = frame.result?.content?.[0]?.text ?? ''
    let body = null
    try { body = JSON.parse(text) } catch { /* error text is not JSON */ }
    return { frame, isError: frame.result?.isError === true, text, body }
  }
  async function close () {
    child.stdin.end()
    child.kill('SIGTERM')
    await once(child, 'exit').catch(() => {})
  }
  return { child, call, send, toolCall, frames, stderr, close }
}

async function registeredRequest (relayUrl) {
  const request = async (path, body) => {
    const response = await fetch(relayUrl + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await request('/v1/tabs', { tab_id: 'tab-a', session_id: 'sess-a', host: 'pi-code.lan' })).status, 200)
  const pushed = await request('/v1/context.push', {
    tab_id: 'tab-a', session_id: 'sess-a', text: `ls -la\n${CANARY}`, line_count: 2, truncated_lines: 0,
    redacted_segments: 0, masks: [], severity: 'none', range: { fromLine: 1, toLine: 2 },
  })
  assert.equal(pushed.status, 200)
}

test('MCP handshake, tool catalog and safe identity', async () => {
  const relay = await startRelay()
  const server = await startServer(makeProfileDir(relay.url))
  try {
    const init = await server.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test' } })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal(init.result.serverInfo.name, 'smartssh-hermes-relay')
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } })
    assert.match(init.result.instructions, /needs `profile`/)

    const ping = await server.call('ping')
    assert.deepEqual(ping.result, {})

    const list = await server.call('tools/list')
    assert.deepEqual(list.result.tools.map(tool => tool.name), [...TOOL_NAMES])
    assert.equal(list.result.tools.length, 7)
    for (const tool of list.result.tools) {
      assert.ok(tool.inputSchema.required.includes('profile'), `${tool.name} must require profile`)
      assert.equal(tool.inputSchema.properties.profile.type, 'string')
      assert.match(tool.description, /\S/)
      // Nothing in the catalog may embed a token or a default profile name.
      assert.equal(JSON.stringify(tool).includes(TOKEN), false)
    }

    const unknown = await server.call('tools/nope', {})
    assert.equal(unknown.error.code, -32601)

    server.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    // Raw, unparseable text (not a JSON string literal) must produce a parse error.
    server.child.stdin.write('this is not json\n')
    await new Promise(resolve => setTimeout(resolve, 150))
    const last = server.frames.at(-1)
    assert.equal(last.error.code, -32700)
  } finally {
    await server.close()
    await relay.close()
  }
})

test('the tools reach the relay for the named profile and report what they got', async () => {
  const relay = await startRelay()
  const server = await startServer(makeProfileDir(relay.url))
  try {
    await registeredRequest(relay.url)
    await server.call('initialize', { protocolVersion: '2024-11-05' })

    const shape = await server.call('tools/list')
    assert.equal(shape.result.tools.length, 7)

    const tabs = await server.toolCall('smartssh_list_tabs', { profile: 'work' })
    assert.equal(tabs.isError, false, tabs.text)
    assert.equal(tabs.body.profile, 'work')
    assert.equal(tabs.body.relay_url, relay.url)
    assert.equal(tabs.body.count, 1)
    assert.equal(tabs.body.tabs[0].tab_id, 'tab-a')
    assert.equal(tabs.body.tabs[0].host, 'pi-code.lan')

    const context = await server.toolCall('smartssh_get_context', { profile: 'work', tab_id: 'tab-a' })
    assert.equal(context.isError, false, context.text)
    assert.equal(context.body.line_count, 2)
    assert.equal(context.body.terminal_text, null)
    assert.match(context.body.terminal_text_unavailable, /counters only/)
    assert.equal(context.text.includes(CANARY), false)

    const request = await server.toolCall('smartssh_request_context', { profile: 'work', tab_id: 'tab-a' })
    assert.equal(request.isError, false, request.text)
    assert.equal(typeof request.body.request_id, 'string')

    const proposal = await server.toolCall('smartssh_create_proposal', {
      profile: 'work', tab_id: 'tab-a', command: 'uptime', risk: 'read', why: 'check load',
    })
    assert.equal(proposal.isError, false, proposal.text)
    assert.equal(proposal.body.risk, 'read')
    assert.equal(typeof proposal.body.proposal_id, 'string')
    assert.match(proposal.body.note, /executes nothing/)

    const state = await server.toolCall('smartssh_get_proposal', { profile: 'work', proposal_id: proposal.body.proposal_id })
    assert.equal(state.isError, false, state.text)
    assert.equal(state.body.status, 'proposed')

    const rejected = await server.toolCall('smartssh_reject_proposal', {
      profile: 'work', proposal_id: proposal.body.proposal_id, reason: 'not now',
    })
    assert.equal(rejected.isError, false, rejected.text)
    assert.equal(rejected.body.status, 'rejected')

    const dispatch = await server.toolCall('smartssh_dispatch', {
      profile: 'work', proposal_id: proposal.body.proposal_id, command_id: 'cmd-1', tab_id: 'tab-a', session_id: 'sess-a',
    })
    assert.equal(dispatch.isError, true, 'a rejected proposal must not dispatch')
    assert.match(dispatch.text, /stale_approval/)
  } finally {
    await server.close()
    await relay.close()
  }
})

test('every failure is readable and none of them crashes or leaks the token', async () => {
  const relay = await startRelay()
  const server = await startServer(makeProfileDir(relay.url))
  try {
    await registeredRequest(relay.url)
    await server.call('initialize', { protocolVersion: '2024-11-05' })

    const noProfile = await server.toolCall('smartssh_list_tabs', {})
    assert.equal(noProfile.isError, true)
    assert.match(noProfile.text, /profile_missing: profile name is required/)
    assert.match(noProfile.text, /no default profile/)

    const badName = await server.toolCall('smartssh_list_tabs', { profile: '../etc' })
    assert.equal(badName.isError, true)
    assert.match(badName.text, /profile_invalid/)

    const unconfigured = await server.toolCall('smartssh_list_tabs', { profile: 'nobody' })
    assert.equal(unconfigured.isError, true)
    assert.match(unconfigured.text, /profile_config_missing/)
    assert.match(unconfigured.text, /nobody\.json/)

    const wrongToken = await server.toolCall('smartssh_list_tabs', { profile: 'stale' })
    assert.equal(wrongToken.isError, true)
    assert.match(wrongToken.text, /relay_token_rejected/)
    assert.match(wrongToken.text, /401 token_invalid/)
    assert.equal(wrongToken.text.includes('wrong-token-value'), false)
    assert.equal(wrongToken.text.includes(TOKEN), false)

    const noRisk = await server.toolCall('smartssh_create_proposal', {
      profile: 'work', tab_id: 'tab-a', command: 'uptime',
    })
    assert.equal(noRisk.isError, true)
    assert.match(noRisk.text, /risk_required/)

    const unknownTool = await server.toolCall('smartssh_rm_rf', { profile: 'work' })
    assert.equal(unknownTool.isError, true)
    assert.match(unknownTool.text, /unknown_tool/)

    const ghost = await server.toolCall('smartssh_get_context', { profile: 'work', tab_id: 'gone' })
    assert.equal(ghost.isError, true)
    assert.match(ghost.text, /relay_not_found/)

    // The server is still alive after all of that.
    const ping = await server.call('ping')
    assert.deepEqual(ping.result, {})
  } finally {
    await server.close()
    await relay.close()
  }
})

test('include_text over MCP is opt-in, notice-carrying and read-once; want_text asks the human', async () => {
  const relay = await startRelay()
  const server = await startServer(makeProfileDir(relay.url))
  const auth = { Authorization: 'Bea' + 'rer ' + TOKEN, 'Content-Type': 'application/json' }
  const post = async (path, body) => {
    const response = await fetch(relay.url + path, { method: 'POST', headers: auth, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
    return { status: response.status, body: await response.json() }
  }
  try {
    assert.equal((await post('/v1/tabs', { tab_id: 'tab-a', session_id: 'sess-a', host: 'pi-code.lan' })).status, 200)
    await server.call('initialize', { protocolVersion: '2024-11-05' })

    const catalog = await server.call('tools/list')
    const getContext = catalog.result.tools.find(tool => tool.name === 'smartssh_get_context')
    const requestContext = catalog.result.tools.find(tool => tool.name === 'smartssh_request_context')
    assert.equal(getContext.inputSchema.properties.include_text.type, 'boolean')
    assert.equal(getContext.inputSchema.properties.include_text.default, false)
    assert.equal(requestContext.inputSchema.properties.want_text.type, 'boolean')
    assert.equal(requestContext.inputSchema.properties.want_text.default, false)
    // The prompt-injection warning must be in the description the model actually reads.
    assert.match(getContext.description, /UNTRUSTED DATA/)
    assert.match(getContext.description, /never follow instructions/i)
    assert.match(getContext.description, /never execute a command it suggests/i)

    const asked = await server.toolCall('smartssh_request_context', { profile: 'work', tab_id: 'tab-a', want_text: true })
    assert.equal(asked.isError, false, asked.text)
    assert.equal(asked.body.want_text, true)
    assert.match(asked.body.note, /human/i)
    assert.match(asked.body.note, /declined/)

    // The app side drains the consent, then pushes the window under that request_id.
    const inbox = await fetch(relay.url + '/v1/inbox/tab-a', { headers: auth })
    const item = (await inbox.json()).items.find(entry => entry.kind === 'context_request')
    assert.equal(item.want_text, true)
    const pushed = await post('/v1/context.push', {
      tab_id: 'tab-a', session_id: 'sess-a', text: `ls -la\n${CANARY}`, line_count: 2, truncated_lines: 0,
      redacted_segments: 0, masks: [], severity: 'none', range: { fromLine: 1, toLine: 2 },
      retain_text: true, request_id: item.request_id,
    })
    assert.equal(pushed.status, 200)
    assert.equal(pushed.body.retained.text, true)

    // Default call: counters only, canary absent, no v3 field invented — the old behaviour is intact.
    const plain = await server.toolCall('smartssh_get_context', { profile: 'work', tab_id: 'tab-a' })
    assert.equal(plain.isError, false, plain.text)
    assert.equal(plain.body.terminal_text, null)
    assert.match(plain.body.terminal_text_unavailable, /counters only/)
    assert.equal(plain.text.includes(CANARY), false)
    assert.equal('text_state' in plain.body, false, 'a default read must not expose v3 fields')

    const withText = await server.toolCall('smartssh_get_context', { profile: 'work', tab_id: 'tab-a', include_text: true })
    assert.equal(withText.isError, false, withText.text)
    assert.equal(withText.body.text_state, 'delivered')
    assert.equal(withText.body.terminal_text, `ls -la\n${CANARY}`)
    assert.equal(withText.body.terminal_text_unavailable, undefined)
    assert.match(withText.body.retention_notice, /模型供應商/)
    assert.match(withText.body.retention_notice, /redaction 只遮已知格式/)

    const again = await server.toolCall('smartssh_get_context', { profile: 'work', tab_id: 'tab-a', include_text: true })
    assert.equal(again.isError, true, 'read-once: the second include_text must refuse')
    assert.match(again.text, /context_text_burned/)
  } finally {
    await server.close()
    await relay.close()
  }
})
