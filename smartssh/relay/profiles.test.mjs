// contract: v59
// profiles.test.mjs — `GET /v1/profiles` on the real relay: the route the app's picker calls.
//
// What has to be true, and why each one matters:
//   - the route answers the names of the directories under the Hermes profiles root, sorted, and
//     nothing else (no path, no metadata, no token);
//   - it is behind the same bearer check as every other route (`401 token_invalid`);
//   - a missing/unreadable directory is an empty list, NOT an error and NOT an invented name;
//   - it is CORS-readable, because the caller is an Electron renderer page, and a 401 must carry the
//     same CORS headers or the app cannot even tell "wrong token" from "relay dead".
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const bearer = 'relay-profiles-test-bearer'
process.env.RELAY_TOKEN = bearer
delete process.env.RELAY_DEV
const { createRelay } = await import('./server.mjs')

const roots = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

function fixtures () {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-relay-profiles-'))
  roots.push(root)
  for (const name of ['project-manager', 'code-guy', 'designer']) mkdirSync(join(root, name))
  // Things that are NOT profiles and must never be offered to a picker.
  writeFileSync(join(root, 'notes.txt'), 'not a profile')
  mkdirSync(join(root, '.hidden'))
  mkdirSync(join(root, '..escape')) // a name no shell/user should ever be handed
  return root
}

async function start (t) {
  const server = createRelay()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolvePromise => {
    server.close(() => resolvePromise())
    server.closeAllConnections?.()
  }))
  return `http://127.0.0.1:${server.address().port}`
}

async function get (baseUrl, path, auth = true) {
  const response = await fetch(baseUrl + path, {
    headers: auth ? { authorization: `Bearer ${bearer}` } : {},
    signal: AbortSignal.timeout(5000),
  })
  return { status: response.status, headers: response.headers, body: await response.json() }
}

test('GET /v1/profiles lists the profile directories, sorted, names only', async t => {
  const root = fixtures()
  process.env.SMARTSSH_HERMES_PROFILES_DIR = root
  t.after(() => { delete process.env.SMARTSSH_HERMES_PROFILES_DIR })
  const baseUrl = await start(t)

  const response = await get(baseUrl, '/v1/profiles')
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { profiles: ['code-guy', 'designer', 'project-manager'] })
  // the shape is exactly one key: no dir, no count, no timestamps, nothing to leak
  assert.deepEqual(Object.keys(response.body), ['profiles'])
  assert.ok(response.headers.get('access-control-allow-origin'), 'the renderer needs CORS on the answer')
  assert.equal(response.headers.get('cache-control'), 'no-store')
})

test('a bad or missing token is 401 token_invalid, with CORS so the app can read the reason', async t => {
  process.env.SMARTSSH_HERMES_PROFILES_DIR = fixtures()
  t.after(() => { delete process.env.SMARTSSH_HERMES_PROFILES_DIR })
  const baseUrl = await start(t)

  const response = await get(baseUrl, '/v1/profiles', false)
  assert.equal(response.status, 401)
  assert.equal(response.body.error, 'token_invalid')
  assert.ok(response.headers.get('access-control-allow-origin'), 'a 401 without CORS reads as a dead relay')
})

test('an unreadable profiles directory is an empty list, never an invented profile', async t => {
  process.env.SMARTSSH_HERMES_PROFILES_DIR = join(tmpdir(), `smartssh-no-such-dir-${process.pid}-${Date.now()}`)
  t.after(() => { delete process.env.SMARTSSH_HERMES_PROFILES_DIR })
  const baseUrl = await start(t)

  const response = await get(baseUrl, '/v1/profiles')
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { profiles: [] })
})

test('PUT on the route is still 404 not_found (the route is read-only)', async t => {
  process.env.SMARTSSH_HERMES_PROFILES_DIR = fixtures()
  t.after(() => { delete process.env.SMARTSSH_HERMES_PROFILES_DIR })
  const baseUrl = await start(t)
  const response = await fetch(`${baseUrl}/v1/profiles`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error, 'not_found')
})
