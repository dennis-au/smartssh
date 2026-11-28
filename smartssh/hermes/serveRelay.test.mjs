// contract: v58
// serveRelay.test.mjs — "the host can actually start the relay on loopback", proved by starting it
// as a child process, talking HTTP to it, and checking the two refusals (no token, open perms).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'serveRelay.mjs')
const TOKEN = 'serve-relay-test-token'

function tokenFile (body = TOKEN, mode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-relay-run-'))
  const path = join(dir, 'relay_token')
  writeFileSync(path, body, { mode })
  chmodSync(path, mode)
  return path
}

async function runToExit (args, env = {}) {
  const child = spawn(process.execPath, [SCRIPT, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RELAY_TOKEN: '', ...env },
  })
  const stdout = []
  const stderr = []
  createInterface({ input: child.stdout }).on('line', line => stdout.push(line))
  createInterface({ input: child.stderr }).on('line', line => stderr.push(line))
  const [code] = await once(child, 'exit')
  return { code, stdout, stderr }
}

test('the relay starts on loopback, needs a bearer token, and serves /v1/tabs', async () => {
  const path = tokenFile()
  const child = spawn(process.execPath, [SCRIPT, '--port', '0', '--token-file', path], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RELAY_TOKEN: '', SMARTSSH_CONFIG_DIR: '' },
  })
  const stderr = []
  createInterface({ input: child.stderr }).on('line', line => stderr.push(line))
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no relay_url within 5 s (stderr: ${stderr.join(' | ')})`)), 5000)
    createInterface({ input: child.stdout }).on('line', line => {
      const match = /^relay_url=(http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim())
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`exited ${code} (stderr: ${stderr.join(' | ')})`)) })
  })
  try {
    assert.ok(stderr.some(line => line.includes('listening on http://127.0.0.1:')), 'must report the bound address')
    assert.equal(stderr.join('\n').includes(TOKEN), false, 'the token must never be logged')

    const anonymous = await fetch(url + '/v1/tabs', { signal: AbortSignal.timeout(5000) })
    assert.equal(anonymous.status, 401)
    assert.equal((await anonymous.json()).error, 'token_invalid')

    const authorised = await fetch(url + '/v1/tabs', {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(authorised.status, 200)
    assert.deepEqual(await authorised.json(), { tabs: [] })
  } finally {
    child.kill('SIGTERM')
    await once(child, 'exit').catch(() => {})
  }
})

test('starting without a token is refused instead of running an open relay', async () => {
  const { code, stderr } = await runToExit(['--port', '0'], { SMARTSSH_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'empty-config-')) })
  assert.equal(code, 2)
  assert.match(stderr.join('\n'), /token_missing/)
  assert.match(stderr.join('\n'), /--token-file/)
})

test('a token file that is not 0600 is refused with the chmod hint', { skip: process.platform === 'win32' ? 'win32 has no POSIX mode bits (see modePolicy in profiles.mjs)' : false }, async () => {
  const { code, stderr } = await runToExit(['--port', '0', '--token-file', tokenFile(TOKEN, 0o644)])
  assert.equal(code, 2)
  assert.match(stderr.join('\n'), /token_permissions/)
  assert.match(stderr.join('\n'), /chmod 600/)
})

test('binding a non-loopback host needs --allow-remote', async () => {
  const { code, stderr } = await runToExit(['--port', '0', '--host', '0.0.0.0', '--token-file', tokenFile()])
  assert.equal(code, 2)
  assert.match(stderr.join('\n'), /host_not_loopback/)
})
