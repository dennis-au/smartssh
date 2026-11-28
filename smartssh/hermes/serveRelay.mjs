#!/usr/bin/env node
// contract: v58
// serveRelay.mjs — start the SmartSSH relay on loopback, with the token read from a 0600 file.
//
// `smartssh/relay/server.mjs` exports `createRelay()` and nothing else: it is a module, not a
// program. This launcher is the missing program, so the host can actually run the thing the app and
// the Hermes tools talk to — without pasting a token into argv or a shell history.
//
//   node smartssh/hermes/serveRelay.mjs --token-file ~/.config/smartssh/relay_token --port 8787
//
// Rules:
//  * A token is mandatory. No token → exit 2 with a readable line; an unauthenticated relay on
//    loopback is still a relay any local process can drive.
//  * Loopback only unless `--allow-remote` is passed, which prints the TLS warning.
//  * The token is never printed, never logged, never put in argv (pass --token-file, or let it fall
//    back to RELAY_TOKEN in the environment).
import { once } from 'node:events'
import { createRelay } from '../relay/server.mjs'
import { readTokenFile, defaultConfigDir, RelayConfigError } from './profiles.mjs'
import { join } from 'node:path'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const USAGE = `usage: node smartssh/hermes/serveRelay.mjs [--port 8787] [--host 127.0.0.1]
                                   [--token-file <path>] [--allow-remote]

  --token-file  read the relay token from this 0600 file (default: RELAY_TOKEN env, then
                ~/.config/smartssh/relay_token when that file exists)
  --allow-remote  bind a non-loopback host; put TLS in front — the relay terminates none`

function parseArgs (argv) {
  const options = { port: 8787, host: '127.0.0.1', tokenFile: '', allowRemote: false }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--help' || flag === '-h') return { help: true }
    if (flag === '--allow-remote') { options.allowRemote = true; continue }
    const value = argv[i + 1]
    if (value === undefined) throw new Error(`option ${flag} needs a value`)
    if (flag === '--port') options.port = Number(value)
    else if (flag === '--host') options.host = value
    else if (flag === '--token-file') options.tokenFile = value
    else throw new Error(`unknown option ${flag}`)
    i += 1
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error('--port must be an integer between 0 and 65535')
  }
  return options
}

function fail (code, message) {
  process.stderr.write(`serveRelay: ${code}: ${message}\n`)
  process.exitCode = 2
}

async function main () {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`serveRelay: ${error.message}\n${USAGE}\n`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(USAGE + '\n')
    return
  }

  let token = ''
  let source = ''
  try {
    const envToken = typeof process.env.RELAY_TOKEN === 'string' ? process.env.RELAY_TOKEN.trim() : ''
    if (options.tokenFile) {
      token = readTokenFile(options.tokenFile)
      source = options.tokenFile
    } else if (envToken) {
      token = envToken
      source = 'RELAY_TOKEN env'
    } else {
      const fallback = join(defaultConfigDir(process.env), 'relay_token')
      token = readTokenFile(fallback)
      source = fallback
    }
  } catch (error) {
    if (error instanceof RelayConfigError) {
      fail(error.code, error.message + ' (pass --token-file <0600 path> or set RELAY_TOKEN)')
      return
    }
    throw error
  }
  if (!token) {
    fail('token_missing', 'no relay token: pass --token-file <0600 path> or set RELAY_TOKEN.')
    return
  }
  if (!LOOPBACK.has(options.host) && !options.allowRemote) {
    fail('host_not_loopback',
      `refusing to bind ${options.host} without --allow-remote; the relay is for loopback (the app and ` +
      'Hermes both run on this host) and terminates no TLS.')
    return
  }

  // createRelay() reads the token from the environment when it is called, so set it there and let it
  // stay the only copy outside this closure.
  process.env.RELAY_TOKEN = token
  const server = createRelay()
  server.listen(options.port, options.host === 'localhost' ? '127.0.0.1' : options.host)
  await once(server, 'listening')
  const address = server.address()
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address
  const where = `http://${host}:${address.port}`
  process.stderr.write(`serveRelay: listening on ${where} (token from ${source}; never printed)\n`)
  if (!LOOPBACK.has(options.host)) {
    process.stderr.write('serveRelay: WARNING bound to a non-loopback host — put TLS in front of this relay.\n')
  }
  // When the caller asked for an ephemeral port, publish the real one on stdout so a script can use it.
  if (options.port === 0) process.stdout.write(`relay_url=${where}\n`)

  const shutdown = () => {
    server.close(() => { process.exitCode = 0 })
    server.closeAllConnections?.()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch(error => {
  process.stderr.write(`serveRelay: fatal: ${error?.message ?? error}\n`)
  process.exitCode = 1
})
