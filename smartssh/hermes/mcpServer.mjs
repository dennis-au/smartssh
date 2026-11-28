#!/usr/bin/env node
// contract: v58
// mcpServer.mjs — the SmartSSH relay bridge as an MCP server over stdio.
//
// Why MCP (see smartssh/docs/adr-hermes-relay-client.md): the smartssh repo must not depend on a
// particular Hermes build, and a stdio MCP server is something any profile can register with
// `hermes mcp add … --command node --args <this file>`. The tools stay profile-agnostic — the
// caller passes `profile` on every call — so the app can offer a profile picker without any Hermes
// code change per profile.
//
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP stdio transport). Nothing is ever
// written to stdout except protocol frames; diagnostics go to stderr.
import { createInterface } from 'node:readline'
import { TOOLS, callTool, readableError } from './tools.mjs'
import { RelayError } from './relayClient.mjs'

export const SERVER_INFO = Object.freeze({ name: 'smartssh-hermes-relay', version: '1.0.0' })
export const PROTOCOL_VERSION = '2024-11-05'

const INSTRUCTIONS =
  'SmartSSH relay bridge. Every tool needs `profile`: the Hermes profile the call is for, which ' +
  'selects that profile\'s relay endpoint and token from ~/.config/smartssh/profiles/. Start with ' +
  'smartssh_list_tabs to get a tab_id. Proposals never execute anything: the SmartSSH app shows ' +
  'them to the user and only the app can run a command.'

export function handleMessage (message, { env = process.env, fetchImpl } = {}) {
  const id = message?.id ?? null
  const reply = payload => ({ jsonrpc: '2.0', id, ...payload })

  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  }
  const method = typeof message.method === 'string' ? message.method : ''
  if (!method) {
    // A response frame from the peer (no method) carries nothing for us to answer.
    return null
  }

  switch (method) {
    case 'initialize': {
      const asked = message.params?.protocolVersion
      return reply({
        result: {
          protocolVersion: typeof asked === 'string' && asked.length > 0 ? asked : PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...SERVER_INFO },
          instructions: INSTRUCTIONS,
        },
      })
    }
    case 'ping':
      return reply({ result: {} })
    case 'tools/list':
      return reply({ result: { tools: TOOLS } })
    case 'tools/call': {
      const name = message.params?.name
      if (typeof name !== 'string' || name.length === 0) {
        return reply({ error: { code: -32602, message: 'tools/call requires params.name' } })
      }
      return callTool(name, message.params?.arguments, { env, fetchImpl }).then(
        result => reply({ result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false } }),
        error => {
          const readable = readableError(error)
          return reply({
            result: {
              content: [{ type: 'text', text: `${readable.code}: ${readable.message}` }],
              isError: true,
              _meta: { code: readable.code, ...(readable.attempts_left === undefined ? {} : { attempts_left: readable.attempts_left }) },
            },
          })
        },
      )
    }
    default:
      if (method.startsWith('notifications/')) return null
      return reply({ error: { code: -32601, message: `Method not found: ${method}` } })
  }
}

async function serve () {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    const text = line.trim()
    if (text.length === 0) continue
    let message
    try {
      message = JSON.parse(text)
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
      continue
    }
    let out
    try {
      out = await handleMessage(message)
    } catch (error) {
      const readable = readableError(error)
      out = { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32603, message: `${readable.code}: ${readable.message}` } }
    }
    if (out) process.stdout.write(JSON.stringify(out) + '\n')
  }
}

if (process.argv[1] && process.argv[1].endsWith('mcpServer.mjs')) {
  process.on('unhandledRejection', error => {
    const readable = error instanceof RelayError ? readableError(error) : { code: 'internal_error', message: String(error?.message ?? error) }
    process.stderr.write(`smartssh-hermes-relay: ${readable.code}: ${readable.message}\n`)
  })
  serve().catch(error => {
    const readable = readableError(error)
    process.stderr.write(`smartssh-hermes-relay: fatal ${readable.code}: ${readable.message}\n`)
    process.exitCode = 1
  })
}
