// contract: v58
// profiles.test.mjs — the "which profile" mechanism: named by the caller, resolved from 0600 files,
// no default, HTTP-only, and never two profiles' endpoints or tokens in one call.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, symlinkSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readProfile, describe, requireProfileName, profileConfigPath, defaultConfigDir } from './profiles.mjs'

function sandbox () {
  const dir = mkdtempSync(join(tmpdir(), 'smartssh-hermes-profiles-'))
  mkdirSync(join(dir, 'profiles'), { recursive: true })
  return dir
}

function writeConfig (dir, name, config, mode = 0o600) {
  const path = join(dir, 'profiles', `${name}.json`)
  writeFileSync(path, JSON.stringify(config), { mode })
  chmodSync(path, mode)
  return path
}

function writeToken (dir, relative, token, mode = 0o600) {
  const path = join(dir, relative)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, token, { mode })
  chmodSync(path, mode)
  return path
}

function expectCode (fn, code, extra = () => {}) {
  try {
    fn()
    assert.fail(`expected ${code}`)
  } catch (error) {
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`)
    assert.equal(typeof error.message, 'string')
    assert.ok(error.message.length > 10, 'error message must be human readable')
    extra(error)
    return error
  }
}

test('a profile name is required and has no default', () => {
  const dir = sandbox()
  const env = { SMARTSSH_CONFIG_DIR: dir }
  for (const value of [undefined, '', '   ']) {
    const error = expectCode(() => readProfile({ profile: value, env }), 'profile_missing')
    assert.match(error.message, /no default profile/i)
    assert.match(error.message, /must name the Hermes profile/i)
  }
  // Even with a perfect config on disk, an empty name resolves nothing.
  writeConfig(dir, 'project-manager', { relay_url: 'http://127.0.0.1:8787' })
  expectCode(() => readProfile({ profile: '', env }), 'profile_missing')
})

test('a profile name can never escape the config dir', () => {
  const dir = sandbox()
  const env = { SMARTSSH_CONFIG_DIR: dir }
  for (const name of ['../etc/passwd', 'a/b', '..', '.hidden', 'with space', '-leading', 'x'.repeat(65)]) {
    expectCode(() => requireProfileName(name), 'profile_invalid')
  }
  assert.equal(requireProfileName(' project-manager '), 'project-manager')
  assert.equal(requireProfileName('work-2.a'), 'work-2.a')
})

test('an unconfigured profile names the file to create', () => {
  const dir = sandbox()
  const env = { SMARTSSH_CONFIG_DIR: dir }
  const expected = profileConfigPath('designer', env)
  const error = expectCode(() => readProfile({ profile: 'designer', env }), 'profile_config_missing')
  assert.equal(error.path, expected)
  assert.ok(error.message.includes(expected))
})

test('the config and token files must be regular 0600 files', () => {
  const dir = sandbox()
  const env = { SMARTSSH_CONFIG_DIR: dir }
  writeConfig(dir, 'work', { relay_url: 'http://127.0.0.1:8787' }, 0o644)
  expectCode(() => readProfile({ profile: 'work', env }), 'profile_config_permissions',
    error => assert.match(error.message, /chmod 600/))

  writeConfig(dir, 'work', { relay_url: 'http://127.0.0.1:8787' })
  writeToken(dir, 'relay_token', 'tok-work', 0o640)
  expectCode(() => readProfile({ profile: 'work', env }), 'token_permissions')

  chmodSync(join(dir, 'relay_token'), 0o600)
  const real = writeToken(dir, 'elsewhere/real.token', 'tok-real')
  // Replace the fallback token with a symlink: refused even though the target is 0600.
  const link = join(dir, 'profiles', 'link.token')
  if (existsSync(link)) rmSync(link)
  symlinkSync(real, link)
  writeConfig(dir, 'symlinked', { relay_url: 'http://127.0.0.1:8787', token_file: 'link.token' })
  expectCode(() => readProfile({ profile: 'symlinked', env }), 'token_symlink')
})

test('an empty or malformed token is refused, and the token never appears in a message', () => {
  const dir = sandbox()
  const env = { SMARTSSH_CONFIG_DIR: dir }
  writeConfig(dir, 'empty', { relay_url: 'http://127.0.0.1:8787' })
  writeToken(dir, 'relay_token', '\n')
  const error = expectCode(() => readProfile({ profile: 'empty', env }), 'token_empty')
  assert.ok(error.message.includes(join(dir, 'relay_token')))

  writeToken(dir, 'relay_token', 'tok with space')
  expectCode(() => readProfile({ profile: 'empty', env }), 'token_malformed')

  // A normal token, with the trailing newline an editor or `echo` leaves behind, is fine.
  writeToken(dir, 'relay_token', 'tok-normal\n')
  assert.equal(readProfile({ profile: 'empty', env }).token, 'tok-normal')
})

test('transport is HTTP only: ssh:// and plain http to a remote host are refused', () => {
  const dir = sandbox()
  const env = { SMARTSSH_CONFIG_DIR: dir }
  const cases = [
    ['ssh://pi-code:22/v1/tabs', 'relay_url_not_http'],
    ['ftp://127.0.0.1:8787', 'relay_url_not_http'],
    ['http://relay.example.test:8787', 'relay_url_insecure'],
    ['not a url', 'relay_url_invalid'],
    ['http://user:pw@127.0.0.1:8787', 'relay_url_invalid'],
  ]
  for (const [relayUrl, code] of cases) {
    writeConfig(dir, 'transport', { relay_url: relayUrl })
    writeToken(dir, 'relay_token', 'tok')
    const error = expectCode(() => readProfile({ profile: 'transport', env }), code)
    if (code === 'relay_url_not_http') assert.match(error.message, /HTTP only/)
  }
  writeConfig(dir, 'transport', { relay_url: 'https://relay.example.test:8787/' })
  writeToken(dir, 'relay_token', 'tok')
  assert.equal(readProfile({ profile: 'transport', env }).relayUrl, 'https://relay.example.test:8787')
  writeConfig(dir, 'transport', { relay_url: 'http://127.0.0.1:8787/' })
  assert.equal(readProfile({ profile: 'transport', env }).relayUrl, 'http://127.0.0.1:8787')
  writeConfig(dir, 'transport', { relay_url: 'http://localhost:8787' })
  assert.equal(readProfile({ profile: 'transport', env }).relayUrl, 'http://localhost:8787')
})

test('two profiles resolve to their own endpoint and token, and describe() leaks neither', () => {
  const dir = sandbox()
  const env = { SMARTSSH_CONFIG_DIR: dir }
  writeConfig(dir, 'pm', { relay_url: 'http://127.0.0.1:8787', token_file: 'pm.token' })
  writeConfig(dir, 'designer', { relay_url: 'http://127.0.0.1:8788', token_file: 'designer.token' })
  writeToken(dir, 'profiles/pm.token', 'tok-pm')
  writeToken(dir, 'profiles/designer.token', 'tok-designer')

  const pm = readProfile({ profile: 'pm', env })
  const designer = readProfile({ profile: 'designer', env })
  assert.equal(pm.relayUrl, 'http://127.0.0.1:8787')
  assert.equal(designer.relayUrl, 'http://127.0.0.1:8788')
  assert.notEqual(pm.token, designer.token)

  for (const resolved of [pm, designer]) {
    const safe = JSON.stringify(describe(resolved))
    assert.equal(safe.includes(resolved.token), false, 'describe() must not contain the token')
    assert.equal(safe.includes('Bearer'), false)
    assert.equal(describe(resolved).token_present, true)
  }
  // Resolving again re-reads disk: a rotated token is picked up, so no stale credential survives.
  writeToken(dir, 'profiles/pm.token', 'tok-pm-rotated')
  assert.equal(readProfile({ profile: 'pm', env }).token, 'tok-pm-rotated')
})

test('SMARTSSH_CONFIG_DIR moves the whole layout (tests and non-default homes)', () => {
  const dir = sandbox()
  assert.equal(defaultConfigDir({ SMARTSSH_CONFIG_DIR: dir }), dir)
  assert.equal(defaultConfigDir({}), join(process.env.HOME ?? '', '.config', 'smartssh'))
  writeConfig(dir, 'work', { relay_url: 'http://127.0.0.1:9000' })
  writeToken(dir, 'relay_token', 'tok-work')
  const resolved = readProfile({ profile: 'work', env: { SMARTSSH_CONFIG_DIR: dir } })
  assert.equal(resolved.configFile, join(dir, 'profiles', 'work.json'))
  assert.equal(resolved.tokenFile, join(dir, 'relay_token'))
})
