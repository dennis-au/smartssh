// contract: v61
// settings-rewire.test.mjs — 儲存 in Settings must rewire the window that is already running.
//
// The defect (UAT v1.0.258, finding F1, high): pressing 儲存 with a new relay URL wrote the file,
// showed a green 成功 chip and listed the hosted profiles — while every tab kept polling the OLD
// relay. `/v1/tabs` on the new relay stayed empty, `context.request` 404'd, prompt samples froze and
// no proposal ever mounted the bar. Restarting the app made it work, which is what "restart to
// apply" looks like from the operator's side.
//
// What this suite proves, at the level the shipped code actually runs:
//
//   1. the HUB (`smartssh/app/relayRewire.mjs`): `apply()` flips to `connecting` and emits `detach`
//      synchronously — before the handshake — so the old poll cannot outlive the save; the answer is
//      generation-bound, so a slow probe from a superseded save can never attach; a failure carries
//      the relay's own code and is never a success.
//   2. the SESSION (`smartssh/app/relayRewireSession.mjs`): the order is detach → reset prompt →
//      attach, and a fake tab proves the old poll stops, the arm state/samples are thrown away, and
//      the new client is built + the tab registered.
//   3. the SHIPPED WIRING: the settings component calls the hub on 儲存 (and only when the connection
//      changed), its chip is bound to a `connecting` tone, the tab subscribes, and the status bar
//      gains the 「（重連中）」 state instead of showing a URL it is not using.
//
// Mutants (each must turn this file RED): drop the `detach` emission (old poll keeps running); drop
// the prompt reset (old samples survive the rebuild); make `connecting` report success (the F1 chip
// shape). A fourth reverse check keeps the no-op save from tearing a working connection down.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import {
  REWIRE_STATES, connectionChanged, createRelayRewireHub, relayHost, rewireChip, savedRewireStatus,
} from '../app/relayRewire.mjs'
import { createRewireSession } from '../app/relayRewireSession.mjs'
import { connectionChip } from '../core/connectionChip.mjs'
import { settingsView } from '../core/settingsView.mjs'
import { statusModel } from '../core/workspaceLayout.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const TAB_TS = 'tabby-terminal/src/api/baseTerminalTab.component.ts'
const TAB_PUG = 'tabby-terminal/src/components/baseTerminalTab.component.pug'
const SETTINGS_TS = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts'
const SETTINGS_PUG = 'tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug'

/** CRLF-folded: the Windows runner checks out CRLF and every assertion is about tokens. */
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const fixtures = []
after(() => { for (const dir of fixtures) rmSync(dir, { recursive: true, force: true }) })

function tempDir (prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  fixtures.push(dir)
  return dir
}

/**
 * A copy of the two modules (+ their one core dependency) so a mutant can be imported from a NEW url:
 * ESM caches by URL, and mutating the file that is already imported proves nothing.
 */
function copyRewireTree () {
  const root = tempDir('smartssh-rewire-')
  for (const rel of ['smartssh/core/hermesConnection.mjs', 'smartssh/app/relayRewire.mjs', 'smartssh/app/relayRewireSession.mjs']) {
    const target = join(root, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readRepo(rel), 'utf8')
  }
  return root
}

function mutate (file, from, to) {
  const before = readFileSync(file, 'utf8')
  assert.ok(before.includes(from), `mutant anchor missing in ${file}: ${JSON.stringify(from)}`)
  const after = before.replace(from, to)
  assert.notEqual(after, before, 'the mutant did not change the file')
  writeFileSync(file, after, 'utf8')
  return { before, after }
}

const freshImport = file => import(`${pathToFileURL(file).href}?m=${Date.now()}-${Math.random()}`)

/** A stand-in for one running terminal tab: its poll, its prompt tracking and its registration. */
function createFakeTab () {
  const tab = {
    /** true while a client is polling; the first thing a rewire must turn off (mutant 1). */
    running: true,
    clientUrl: 'http://127.0.0.1:8801',
    /** Armed state + samples learned from the OLD relay (mutant 2). */
    samples: 3,
    armed: true,
    registers: 0,
    chips: [],
  }
  tab.stack = {
    detach: () => { tab.running = false; tab.clientUrl = '' },
    resetPrompt: () => { tab.samples = 0; tab.armed = false },
    attach: (config) => { tab.running = true; tab.clientUrl = String(config?.baseUrl ?? ''); tab.registers += 1 },
    onState: chip => tab.chips.push(chip),
  }
  return tab
}

function runScenario ({ hub, tab }) {
  const session = createRewireSession({ hub, ...tab.stack })
  return session
}

/* ------------------------------------------------------------------ the hub */

test('apply() stops the old client BEFORE the handshake and is never green while connecting', async () => {
  const tab = createFakeTab()
  let release
  const hub = createRelayRewireHub({
    probe: () => new Promise(resolveProbe => { release = resolveProbe }),
  })
  runScenario({ hub, tab })
  const done = hub.apply({ relayUrl: 'https://smartssh.dentools.dev', token: 'crew-value-123', profile: 'code-guy' })

  // Synchronously after 儲存: the old poll is gone, the prompt state is gone, and the chip is not green.
  assert.equal(tab.running, false, 'the old client kept polling while the new one was being built')
  assert.equal(tab.clientUrl, '', 'the old relay URL survived the save')
  assert.equal(tab.samples, 0, 'old prompt samples survived the rebuild')
  assert.equal(tab.armed, false, 'the old arm state survived the rebuild')
  assert.equal(hub.state, 'connecting')
  const during = tab.chips[tab.chips.length - 1]
  assert.equal(during.tone, 'connecting')
  assert.equal(during.success, false, 'the chip claimed success while the handshake was still running')
  assert.ok(!tab.chips.some(chip => chip.success), 'a success chip appeared before the new relay answered')
  assert.match(during.label, /重連中/, 'the chip must say 重連中 while rewiring')
  assert.match(during.label, /smartssh\.dentools\.dev/, 'the chip must name the relay being connected')

  release({ ok: true, tabs: 2 })
  const result = await done
  assert.equal(result.ok, true)
  assert.equal(tab.running, true)
  assert.equal(tab.clientUrl, 'https://smartssh.dentools.dev')
  assert.equal(tab.registers, 1, 'the tab was not re-registered on the new relay')
  assert.equal(tab.chips[tab.chips.length - 1].tone, 'online')
  assert.equal(tab.chips[tab.chips.length - 1].success, true)
})

test('a failed handshake leaves the tab stopped and reports the relay code, not success', async () => {
  const tab = createFakeTab()
  const hub = createRelayRewireHub({
    probe: async () => ({ ok: false, code: 'token_invalid', message: 'HTTP 401 token_invalid' }),
  })
  runScenario({ hub, tab })
  const result = await hub.apply({ relayUrl: 'https://smartssh.dentools.dev', token: 'stale', profile: 'code-guy' })

  assert.equal(result.ok, false)
  assert.equal(hub.state, 'error')
  assert.equal(hub.current().reason, 'token_invalid')
  assert.equal(tab.running, false, 'a failed handshake must not leave a client polling')
  const chip = tab.chips[tab.chips.length - 1]
  assert.equal(chip.tone, 'offline', 'a failed handshake must be red')
  assert.equal(chip.success, false)
  assert.match(chip.label, /token_invalid/, 'the failure must name the reason')
  assert.match(chip.label, /連線失敗/)
})

test('a thrown probe is reported as relay_unreachable, never as a success', async () => {
  const hub = createRelayRewireHub({ probe: async () => { throw new Error('ECONNREFUSED') } })
  const result = await hub.apply({ relayUrl: 'http://127.0.0.1:9', token: 'any', profile: 'p' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'relay_unreachable')
  assert.equal(hub.state, 'error')
  assert.equal(rewireChip({ state: 'error', reason: 'relay_unreachable' }).success, false)
})

test('a slow answer from a superseded save can never attach the old config', async () => {
  const tab = createFakeTab()
  const answers = []
  const hub = createRelayRewireHub({
    probe: () => new Promise(resolveProbe => { answers.push(resolveProbe) }),
  })
  runScenario({ hub, tab })
  const first = hub.apply({ relayUrl: 'https://first.example', token: 'a', profile: 'p' })
  const second = hub.apply({ relayUrl: 'https://second.example', token: 'b', profile: 'p' })

  answers[1]({ ok: true, tabs: 1 })
  await second
  answers[0]({ ok: true, tabs: 1 })
  const stale = await first

  assert.equal(stale.superseded, true)
  assert.equal(hub.current().baseUrl, 'https://second.example')
  assert.equal(tab.clientUrl, 'https://second.example', 'the superseded save attached the wrong relay')
  assert.equal(tab.registers, 1, 'two saves registered the tab twice')
})

test('the token never appears in a snapshot, an event or a chip', async () => {
  const tab = createFakeTab()
  const hub = createRelayRewireHub({ probe: async () => ({ ok: true, tabs: 0 }) })
  runScenario({ hub, tab })
  await hub.apply({ relayUrl: 'https://smartssh.dentools.dev', token: 'crew-value-123', profile: 'code-guy' })
  const surface = JSON.stringify({ current: hub.current(), chips: tab.chips })
  assert.ok(!surface.includes('crew-value-123'), 'the relay token leaked into UI state')
})

test('clearing the credential disables the connection without trying a handshake', () => {
  const tab = createFakeTab()
  const hub = createRelayRewireHub({ probe: async () => { throw new Error('must not be called') } })
  runScenario({ hub, tab })
  hub.disable({ reason: 'token_cleared' })
  assert.equal(hub.state, 'idle')
  assert.equal(tab.running, false)
  assert.equal(tab.chips[tab.chips.length - 1].tone, 'off')
})

test('chips: only online is a success, and every state maps to one tone', () => {
  for (const state of REWIRE_STATES) {
    const chip = rewireChip({ state, relayUrl: 'https://smartssh.dentools.dev' })
    assert.equal(chip.state, state)
    assert.equal(chip.success, state === 'online', `${state} reported the wrong success flag`)
    if (state !== 'online') assert.notEqual(chip.tone, 'online', `${state} was toned as online`)
  }
  assert.equal(rewireChip({ state: 'nonsense' }).state, 'error', 'an unknown state must fail closed')
  assert.equal(relayHost('https://smartssh.dentools.dev'), 'smartssh.dentools.dev')
  assert.equal(relayHost('not a url'), '')
})

test('saving only rewires when the connection actually changed', () => {
  const previous = { relayUrl: 'https://a.example' }
  assert.equal(connectionChanged({ previous, relayUrl: 'https://a.example', token: '' }), false,
    'an unchanged save would tear down a working connection')
  assert.equal(connectionChanged({ previous, relayUrl: 'https://b.example', token: '' }), true)
  assert.equal(connectionChanged({ previous, relayUrl: 'https://a.example', token: 'typed' }), true,
    'a typed credential is a change even when the URL is not')
  const status = savedRewireStatus({ relayUrl: 'https://b.example', profile: 'code-guy' })
  assert.equal(status.tone, 'connecting', 'a save must not report success before the handshake')
  assert.equal(status.code, 'rewiring')
})

/* ------------------------------------------------------------------ the shipped wiring */

test('the settings component publishes the save to the hub and only when it changed', () => {
  const ts = readRepo(SETTINGS_TS)
  assert.match(ts, /import \{[\s\S]{0,200}?applyRelayRewire,[\s\S]{0,200}?\} from '\.\.\/\.\.\/\.\.\/smartssh\/app\/relayRewire\.mjs'/,
    'the settings component does not import the rewire hub')
  assert.match(ts, /subscribeRelayRewire\(/, 'the verdict chip is not bound to the live connection')
  const save = /save \(\)(: [A-Za-z<>|]+|: Promise<void>)? \{[\s\S]*?\n    \}/.exec(ts)
  assert.ok(save, 'save() not found')
  assert.match(save[0], /connectionChanged\(\{ previous: before, relayUrl: saved\.relayUrl, token: typed \}\)/,
    'save() does not compare the saved connection with the one in use')
  assert.match(save[0], /applyRelayRewire\(\{/, 'save() never rewires the running window (F1)')
  assert.match(save[0], /savedRewireStatus\(\{/, 'save() still reports a plain success before the handshake')
  assert.ok(save[0].indexOf('applyRelayRewire(') > save[0].indexOf('savedRewireStatus('),
    'the chip must be set to 連線中 before the handshake starts')
  const clear = /clearToken \(\): void \{[\s\S]*?\n    \}/.exec(ts)
  assert.ok(clear && /disableRelayRewire\(/.test(clear[0]), 'clearing the credential must stop the client too')
})

test('the settings chip has a connecting tone that is not the success fill', () => {
  const pug = readRepo(SETTINGS_PUG)
  assert.match(pug, /\[class\.chip-connecting\]="view\.verdict\.tone === 'connecting'"/,
    'the settings chip has no 連線中 tone')
  assert.match(pug, /\[attr\.data-hermes-tone\]='view\.verdict\.tone'/,
    'the acceptance probe cannot read the chip tone')
  const view = settingsView({
    hasToken: true, configured: true, profile: 'p', profileState: 'ready', profiles: ['p'],
    status: { code: 'rewiring', tone: 'connecting', message: '正在重連' },
  })
  assert.equal(view.verdict.tone, 'connecting')
  assert.equal(view.verdict.label, '連線中', 'a connecting verdict must not read 成功')
})

test('the terminal tab subscribes to saves and tears down the old stack first', () => {
  const ts = readRepo(TAB_TS)
  assert.match(ts, /import \{ createRewireSession \} from '\.\.\/\.\.\/\.\.\/smartssh\/app\/relayRewireSession\.mjs'/)
  assert.match(ts, /import \{ getSharedRelayRewireHub \} from '\.\.\/\.\.\/\.\.\/smartssh\/app\/relayRewire\.mjs'/)
  const session = /createRewireSession\(\{[\s\S]{0,900}?\n            \}\)/.exec(ts)
  assert.ok(session, 'the tab never creates a rewire session')
  assert.match(session[0], /hub: getSharedRelayRewireHub\(\)/, 'the tab is not subscribed to the shared hub')
  assert.match(session[0], /detach: \(\) => this\.detachSmartSSHRelay\(\)/, 'the old client is not stopped')
  assert.match(session[0], /resetPrompt: \(\) => this\.resetSmartSSHPromptTracking\(\)/, 'prompt tracking is not reset')
  assert.match(session[0], /attach: \(config: any\) => this\.attachSmartSSHRelayConnection\(config\)/,
    'the new client is never built')
  const detach = /detachSmartSSHRelay \(\): void \{[\s\S]*?\n    \}/.exec(ts)
  assert.ok(detach, 'detachSmartSSHRelay() not found')
  for (const stop of ['smartsshRelaySupervisor\\?\\.stop\\(\\)', 'smartsshRelayWork\\?\\.stop\\(\\)',
    'smartsshContextPusher\\?\\.stop\\(\\)', 'smartsshHeartbeat\\?\\.stop\\(\\)', 'smartsshRelayBridge\\?\\.stop\\(\\)']) {
    assert.match(detach[0], new RegExp(stop), `detachSmartSSHRelay() does not stop ${stop}`)
  }
  assert.match(detach[0], /smartsshProposalService\?\.dismiss\(\)/,
    'a pending proposal from the old relay is carried across')
  assert.match(detach[0], /smartsshRelayContext = \{ proposalId: '', tabId: '', sessionId: '' \}/,
    'the old proposal identity is carried across')
  const reset = /resetSmartSSHPromptTracking \(\): void \{[\s\S]*?\n    \}/.exec(ts)
  assert.ok(reset, 'resetSmartSSHPromptTracking() not found')
  assert.match(reset[0], /smartsshFeedSinceSample = false/)
  assert.match(reset[0], /setToken\(\{ token: '', tokenTrusted: false \}\)/,
    'the old arm state survives the rewire')
  const attach = /attachSmartSSHRelayConnection \(config: any\): void \{[\s\S]*?\n    \}/.exec(ts)
  assert.ok(attach, 'attachSmartSSHRelayConnection() not found')
  assert.match(attach[0], /createRelayClientFromConfig\(\{/, 'the new client is not built from the new config')
  assert.match(attach[0], /createRelayBridge\(\{/, 'the bridge still points at the old client')
  assert.match(attach[0], /this\.attachSmartSSHRelay\(client\)/, 'the new client is never started')
})

test('the tab chip is gated on the relay identity and names the live relay', () => {
  const pug = readRepo(TAB_PUG)
  assert.match(pug, /\*ngIf='smartsshRelayUrl'/, 'the chip disappears during a rewire instead of saying 重連中')
  assert.match(pug, /\[attr\.data-smartssh-relay\]='smartsshRelayUrl'/, 'the chip cannot be probed for its relay')
  const ts = readRepo(TAB_TS)
  assert.match(ts, /relayUrl: this\.smartsshRelayUrl/, 'the chip label does not carry the live relay host')
  assert.match(ts, /__smartsshRelayState = chip\.state/, 'the status bar never learns the rewire state')
})

test('the status bar says 重連中 instead of showing a relay it is not using', () => {
  const rewiring = statusModel({ user: 'root', host: 'test01', relayUrl: 'https://smartssh.dentools.dev', relayState: 'connecting' })
  assert.equal(rewiring.midFull, 'https://smartssh.dentools.dev（重連中）')
  assert.match(rewiring.mid, /重連中/)
  const online = statusModel({ relayUrl: 'https://smartssh.dentools.dev', relayState: 'online' })
  assert.equal(online.midFull, 'https://smartssh.dentools.dev')
  const failed = statusModel({ relayUrl: 'https://smartssh.dentools.dev', relayState: 'error' })
  assert.match(failed.midFull, /連線失敗/)
  const unset = statusModel({})
  assert.equal(unset.midFull, 'relay 未連線')
})

test('the connection chip names the relay it describes and shows the failure cause', () => {
  const online = connectionChip({ state: 'online', relayUrl: 'https://smartssh.dentools.dev' })
  assert.match(online.label, /smartssh\.dentools\.dev/)
  const offline = connectionChip({ state: 'offline', cause: 'token', relayUrl: 'https://smartssh.dentools.dev' })
  assert.match(offline.label, /離線/)
  assert.match(offline.label, /token/)
  assert.equal(connectionChip({ state: 'online' }).label, '連線：正常', 'the default label changed')
})

/* ------------------------------------------------------------------ mutants */

test('mutant 1: save without a detach keeps the old poll running — must be caught', async () => {
  const root = copyRewireTree()
  const file = join(root, 'smartssh/app/relayRewire.mjs')
  mutate(file, "    emit({ type: 'detach', generation: gen, baseUrl, cause: why, config })",
    '    /* mutant: the old client is never told to stop */')
  const { createRelayRewireHub: createHub } = await freshImport(file)
  const tab = createFakeTab()
  const hub = createHub({ probe: async () => ({ ok: true, tabs: 1 }) })
  createRewireSession({ hub, ...tab.stack })
  await hub.apply({ relayUrl: 'https://smartssh.dentools.dev', token: 'x', profile: 'p' })
  // The real module stops the old client; the mutant leaves it polling, which is exactly what the
  // assertion in the first test refuses.
  assert.equal(tab.running, true, 'the mutant stopped the old client — the anchor missed')
  assert.equal(tab.samples, 3, 'the mutant reset prompt tracking — the anchor missed')
  // The first test's own assertion, applied to the mutant: this is what "必紅" means.
  assert.throws(() => assert.equal(tab.running, false), 'the old-poll assertion does not catch mutant 1')
})

test('mutant 2: a rebuild that keeps the old prompt samples — must be caught', async () => {
  const root = copyRewireTree()
  const file = join(root, 'smartssh/app/relayRewireSession.mjs')
  mutate(file, "      call(resetPrompt, event, 'reset')", '      /* mutant: keep the old samples */')
  const { createRelayRewireHub: createHub } = await freshImport(join(root, 'smartssh/app/relayRewire.mjs'))
  const { createRewireSession: createSession } = await freshImport(file)
  const tab = createFakeTab()
  const hub = createHub({ probe: async () => ({ ok: true, tabs: 1 }) })
  createSession({ hub, ...tab.stack })
  await hub.apply({ relayUrl: 'https://smartssh.dentools.dev', token: 'x', profile: 'p' })
  assert.equal(tab.samples, 3, 'the mutant reset the samples — the anchor missed')
  assert.equal(tab.armed, true, 'the mutant disarmed the tab — the anchor missed')
  assert.throws(() => assert.equal(tab.samples, 0), 'the sample-reset assertion does not catch mutant 2')
})

test('mutant 3: connecting shown as success — must be caught', async () => {
  const root = copyRewireTree()
  const file = join(root, 'smartssh/app/relayRewire.mjs')
  mutate(file, "return { state: 'connecting', tone: 'connecting', label: `重連中…${where}`, message: '', success: false }",
    "return { state: 'connecting', tone: 'online', label: `重連中…${where}`, message: '', success: true }")
  const { rewireChip: mutantChip } = await freshImport(file)
  const chip = mutantChip({ state: 'connecting', relayUrl: 'https://smartssh.dentools.dev' })
  assert.equal(chip.success, true, 'the mutant chip still refuses success — the anchor missed')
  assert.equal(chip.tone, 'online')
  // …and the real module must never do that.
  assert.equal(rewireChip({ state: 'connecting' }).success, false)
  assert.equal(rewireChip({ state: 'connecting' }).tone, 'connecting')
  assert.throws(() => assert.equal(chip.success, false), 'the not-green assertion does not catch mutant 3')
})
