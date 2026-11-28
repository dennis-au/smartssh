// contract: v57
// smartssh/verify/approve-binding.test.mjs — the 批准 / 唔好 buttons, from the click to the wire.
//
// t_d2f53aeb: `(approve)` had zero bindings, `.act(` had zero non-test callers and `smartsshBar`'s
// outputs had no listener. A proposal could reach ARMED, the bar could render 批准, and pressing it
// did nothing: no state move, no relay dispatch, no bytes to the shell.
//
// This spec pins the whole chain, and it is deliberately NOT a service-level test:
//
//   bar template  (click)="approve.emit()"        <- parsed from smartsshBar.component.ts
//   pug binding   (approve)='approveSmartSSH()'   <- parsed from baseTerminalTab.component.pug
//   host handler  approveSmartSSH()               <- must be declared in baseTerminalTab.component.ts
//   barActions    createProposalActions().approve()
//   service       proposalService.approve()  -> state 'executing'
//   relayBridge   POST /v1/command.dispatch   <- a real relay v2 server records the request
//   pty           sendInput('<command>\r')
//
// The click never calls the service directly: the button's click expression, the output name and the
// handler name all come from the shipped templates, so deleting the binding turns this file red.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import pkg from '@xterm/headless'

import { createProposalService } from '../app/proposalService.mjs'
import {
  ACTION_KEYS, REFUSAL_REASONS, approveGuard, createProposalActions, refusalMessage, targetAllowlist,
} from '../app/barActions.mjs'
import { createRelayBridge } from '../app/relayBridge.mjs'
import { createRelayClient } from '../app/relayClient.mjs'
import { createRelay } from '../relay/server.mjs'
import { createStore } from '../relay/state.mjs'

const { Terminal } = pkg

const TOKEN = 'approve-binding-relay-token'
// The learned prompt terminator (what an armed session is armed with), NOT the relay bearer token.
const PROMPT_TOKEN = '>'
const TAB = 'tab-approve'
const SESSION = 'session-approve'
const OTHER_TAB = 'tab-other'
const CMD_PROMPT = 'C:\\Users\\hermes>'
const COMMAND = 'echo approved'
const write = (term, text) => new Promise(resolve => term.write(text, resolve))

const read = path => readFileSync(new URL(`../../tabby-terminal/src/${path}`, import.meta.url), 'utf8')
const PUG = read('components/baseTerminalTab.component.pug')
const BAR = read('components/smartsshBar.component.ts')
const HOST = read('api/baseTerminalTab.component.ts')

// --------------------------------------------------------------------------- the shipped templates

/**
 * The `smartssh-bar( ... )` element's bindings, read out of the shipped pug.
 * Throws when the element is missing or a binding is absent — which is the exact defect this task
 * exists for, so a mutant that deletes `(approve)` cannot pass through here.
 * @param {string} pugText
 */
export function barBindings (pugText) {
  const start = pugText.search(/^[ \t]*smartssh-bar[ \t]*\(/m)
  assert.ok(start >= 0, 'baseTerminalTab.component.pug has no smartssh-bar( ... ) element')
  const open = pugText.indexOf('(', start)
  let depth = 0
  let end = -1
  for (let i = open; i < pugText.length; i++) {
    if (pugText[i] === '(') depth++
    else if (pugText[i] === ')') {
      depth--
      if (depth === 0) { end = i; break }
    }
  }
  assert.ok(end > open, 'smartssh-bar( ... ) is never closed')
  const block = pugText.slice(open + 1, end)
  const binding = name => {
    const match = new RegExp(`\\(${name}\\)\\s*=\\s*'([^']*)'`).exec(block)
    return match ? match[1].trim() : ''
  }
  const approve = binding('approve')
  const reject = binding('reject')
  assert.ok(approve, 'smartssh-bar has no (approve) binding: pressing 批准 reaches no handler (t_d2f53aeb)')
  assert.ok(reject, 'smartssh-bar has no (reject) binding: pressing 唔好 reaches no handler')
  return { block, approve, reject }
}

/** The approve / reject button's click expression, read out of the bar's own template. */
export function buttonClick (templateText, control) {
  const pattern = new RegExp(`\\*ngIf="has\\('${control}'\\)"[\\s\\S]{0,200}?\\(click\\)="([^"]+)"`)
  const match = pattern.exec(templateText)
  assert.ok(match, `smartsshBar's ${control} button is missing, or lost its (click) binding`)
  return match[1].trim()
}

/** `approve.emit()` -> `approve`: the component output the button fires. */
export function emittedOutput (clickExpression) {
  const match = /^([A-Za-z_$][\w$]*)\.emit\(\)$/.exec(clickExpression)
  assert.ok(match, `the button click is not a component output emit: ${JSON.stringify(clickExpression)}`)
  return match[1]
}

/**
 * The component's method table for the bar's two actions. These delegate to the same
 * createProposalActions() instance the app builds in startSmartSSHProposal().
 */
export function componentHandlers (actions) {
  return {
    approveSmartSSH: () => actions.approve(),
    rejectSmartSSH: () => actions.reject(),
  }
}

/**
 * Press a bar button the way Angular does, using only text that ships in the repo:
 * the click expression names the output, the pug binding names the host handler, and the host
 * handler is the component's own method (asserted to be declared in the component source).
 * @returns {any} whatever the handler returned
 */
export function clickBar (actions, control = 'approve', sources = {}) {
  const pug = sources.pug ?? PUG
  const bar = sources.bar ?? BAR
  const host = sources.host ?? HOST
  const bindings = barBindings(pug)
  const output = emittedOutput(buttonClick(bar, control))
  const expression = bindings[output]
  assert.ok(expression, `the bar emits "${output}" but the pug binds no handler to it`)
  const call = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(expression)
  assert.ok(call, `pug binding (${output})='${expression}' is not a host method call`)
  const handler = componentHandlers(actions)[call[1]]
  assert.ok(handler, `pug binds (${output}) to ${call[1]}(), which no component method provides`)
  assert.match(host, new RegExp(`^\\s*${call[1]}\\s*\\(\\s*\\)`, 'm'),
    `baseTerminalTab.component.ts does not declare ${call[1]}()`)
  return handler()
}

// --------------------------------------------------------------------------- fixtures

function reader (term) {
  const active = () => term.buffer.active
  return {
    get cols () { return term.cols },
    get rows () { return term.rows },
    get cursorX () { return active().cursorX },
    get cursorY () { return active().cursorY },
    get baseY () { return active().baseY },
    get viewportY () { return active().viewportY },
    get altScreen () { return active().type === 'alternate' },
    get selection () { return false },
    getLine (y) { return active().getLine(y) },
  }
}

const waitFor = async (predicate, { ms = 3000, step = 10 } = {}) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, step))
  }
  return predicate()
}

/**
 * A real relay v2 server, a real relay client whose HTTP is recorded, an armed proposal service on a
 * real xterm buffer, and the relay bridge watching the same model — i.e. the app's actual wiring,
 * minus the DOM (which the click harness supplies).
 */
async function fixture (t, {
  risk = 'write',
  target = { tabId: TAB, sessionId: SESSION },
  own = { tabId: TAB, sessionId: SESSION },
  canFeed = () => true,
} = {}) {
  const previousToken = process.env.RELAY_TOKEN
  const previousDev = process.env.RELAY_DEV
  delete process.env.RELAY_DEV
  process.env.RELAY_TOKEN = TOKEN
  const store = createStore()
  const server = createRelay({ store })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
    if (previousToken === undefined) delete process.env.RELAY_TOKEN
    else process.env.RELAY_TOKEN = previousToken
    if (previousDev !== undefined) process.env.RELAY_DEV = previousDev
  }))

  // Every HTTP request the app makes, recorded at the transport, so "called the relay" is a fact.
  const http = []
  const fetchImpl = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    http.push({ method: init.method ?? 'GET', path: new URL(String(url)).pathname, body })
    return fetch(url, init)
  }
  const client = createRelayClient({ baseUrl, token: TOKEN, timeoutMs: 2000, fetchImpl })

  // The dispatch arguments, exactly as the bridge hands them to the client.
  const dispatches = []
  const spyClient = {
    ...client,
    dispatch: args => {
      dispatches.push(args)
      return client.dispatch(args)
    },
  }

  const term = new Terminal({ cols: 80, rows: 8, allowProposedApi: true })
  await write(term, CMD_PROMPT)
  const service = createProposalService({
    buffer: () => reader(term),
    token: { token: '', tokenTrusted: false },
    clock: { now: Date.now },
    intervalMs: 0,
    schedule: false,
    quietMs: 100,
    autoRun: 'off',
    metrics: false,
  })
  t.after(() => { service.stop(); term.dispose() })

  // Arm, mount the bar, and let the relay own a proposal with the same id the app will report.
  service.setToken({ token: PROMPT_TOKEN, tokenTrusted: true })
  service.tick()
  assert.equal(service.armed(), true)
  assert.equal(service.gate().gate, 'clean', `gate must be clean to mount the bar, got ${service.gate().reason}`)
  const created = store.createProposal({ tab_id: TAB, session_id: SESSION, risk, command: COMMAND, why: 'binding' })
  const proposalId = created.body.proposal_id
  assert.ok(proposalId)
  service.propose({ command: COMMAND, risk, why: 'binding' })
  service.tick()
  assert.equal(service.state(), 'proposed', 'the bar must be mounted before a button can be pressed')

  const bridge = createRelayBridge({
    service,
    client: spyClient,
    config: { configured: true, cause: '' },
    proposalId,
    tabId: TAB,
    sessionId: SESSION,
    commandId: () => 'command-approve-1',
  })
  bridge.start()
  t.after(() => bridge.stop())

  const fed = []
  const recorded = []
  const actions = createProposalActions({
    service,
    proposalId: () => proposalId,
    target: () => target,
    own: () => own,
    canFeed,
    feed: command => fed.push(command),
    record: entry => recorded.push(entry),
    clock: { now: () => 1795893000000 },
  })

  return { store, service, bridge, actions, proposalId, http, dispatches, fed, recorded }
}

// --------------------------------------------------------------------------- approve

test('pressing 批准 dispatches exactly {commandId, proposalId, tabId, sessionId, confirm: undefined}', async (t) => {
  const f = await fixture(t)

  const result = clickBar(f.actions, 'approve')

  assert.equal(result.ok, true, `the click must execute, got ${JSON.stringify(result)}`)
  assert.equal(result.outcome, 'dispatched')
  assert.ok(await waitFor(() => f.dispatches.length === 1), 'the approval must reach the relay bridge')
  // The spy fills before the round trip, so wait on the relay's own state: that is the proof the
  // dispatch was accepted, not merely sent.
  assert.ok(await waitFor(() => f.store.proposals.get(f.proposalId)?.status === 'executing'),
    'the relay must accept the dispatch and move the proposal to executing')

  // The payload is the contract: five keys, and `confirm` present-but-undefined (the bridge reads an
  // untyped code, so the object must not silently grow or lose a field).
  const payload = f.dispatches[0]
  assert.deepEqual(Object.keys(payload).sort(), ['commandId', 'confirm', 'proposalId', 'sessionId', 'tabId'])
  assert.ok('confirm' in payload, 'confirm must be present, even when there is no code')
  assert.equal(payload.confirm, undefined, 'no confirmation code was typed, so confirm is undefined')
  assert.deepEqual(payload, {
    commandId: 'command-approve-1',
    proposalId: f.proposalId,
    tabId: TAB,
    sessionId: SESSION,
    confirm: undefined,
  })

  // The command actually ran in this tab: the pty got the bytes, Enter included.
  assert.deepEqual(f.fed, [COMMAND + '\r'], 'the approved command must be fed to this tab\'s shell')
  assert.equal(f.service.state(), 'executing')

  // Machine-verifiable record of the click.
  const record = f.actions.last()
  assert.deepEqual(Object.keys(record).sort(), [...ACTION_KEYS].sort(), 'the record has a fixed key set')
  assert.equal(record.action, 'approve')
  assert.equal(record.outcome, 'dispatched')
  assert.equal(record.proposalId, f.proposalId)
  assert.equal(record.tabId, TAB)
  assert.equal(record.sessionId, SESSION)
  assert.equal(f.recorded.length, 1, 'the host sink receives the same record')
  assert.equal(JSON.stringify(record).includes(TOKEN), false, 'the record must never carry the relay token')

  // The relay itself moved: a real POST /v1/command.dispatch, snake_case, no `confirm` key on the wire.
  const dispatchHttp = f.http.find(entry => entry.method === 'POST' && entry.path === '/v1/command.dispatch')
  assert.ok(dispatchHttp, 'the approval must be a real POST /v1/command.dispatch')
  assert.equal(dispatchHttp.body.proposal_id, f.proposalId)
  assert.equal(dispatchHttp.body.command_id, 'command-approve-1')
  assert.equal(dispatchHttp.body.tab_id, TAB)
  assert.equal(dispatchHttp.body.session_id, SESSION)
  assert.equal('confirm' in dispatchHttp.body, false)
  assert.equal(f.store.proposals.get(f.proposalId).status, 'executing')
  assert.equal(f.store.dispatchCount, 1)
})

// --------------------------------------------------------------------------- reject

test('pressing 唔好 calls POST /v1/proposal/<id>/reject and leaves no approval behind', async (t) => {
  const f = await fixture(t)

  const result = clickBar(f.actions, 'reject')

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.state, 'rejected')
  assert.ok(await waitFor(() => f.store.proposals.get(f.proposalId)?.status === 'rejected'),
    'the rejection must reach the relay (POST /v1/proposal/<id>/reject)')

  const rejectHttp = f.http.find(entry => entry.method === 'POST' && entry.path === `/v1/proposal/${f.proposalId}/reject`)
  assert.equal(rejectHttp.body.reason, 'user_rejected')
  assert.equal(f.store.proposals.get(f.proposalId).status, 'rejected')
  assert.equal(f.dispatches.length, 0, 'a rejection must never dispatch')
  assert.deepEqual(f.fed, [], 'a rejection must never feed the shell')

  const record = f.actions.last()
  assert.equal(record.action, 'reject')
  assert.equal(record.outcome, 'rejected')
  assert.equal(record.proposalId, f.proposalId)
})

// --------------------------------------------------------------------------- refusals

test('an unarmed bar refuses the click, says why, and dispatches nothing', async (t) => {
  const f = await fixture(t)
  // The token is lost while the bar is mounted: the service freezes the proposal (offline/token).
  f.service.setToken({ token: '', tokenTrusted: false })
  f.service.tick()
  assert.equal(f.service.state(), 'offline')

  const result = clickBar(f.actions, 'approve')

  assert.equal(result.ok, false)
  assert.equal(result.reason, REFUSAL_REASONS.UNARMED)
  assert.equal(f.dispatches.length, 0, 'nothing may be dispatched without a token')
  assert.deepEqual(f.fed, [], 'nothing may be fed without a token')

  const record = f.actions.last()
  assert.equal(record.action, 'approve')
  assert.equal(record.outcome, 'refused')
  assert.equal(record.reason, 'unarmed')

  // The reason is on the model the bar renders, in words a person can act on.
  const model = f.service.model()
  assert.equal(model.refusal, 'unarmed')
  assert.match(model.refusalMessage, /未武裝/)
  assert.match(model.refusalMessage, /token/)
  assert.equal(JSON.stringify(model).includes(TOKEN), false, 'the model must never carry the relay token')
  // ...and the bar template actually renders that field (a service field nobody shows is not "shown").
  assert.match(BAR, /\*ngIf="refusal"/)
  assert.match(BAR, /\[attr\.data-refusal\]="refusalReason"/)
  assert.match(BAR, /\{\{\s*refusal\s*\}\}/)
})

test('a proposal addressed to another tab is refused instead of run', async (t) => {
  const f = await fixture(t, { target: { tabId: OTHER_TAB, sessionId: SESSION }, own: { tabId: TAB, sessionId: SESSION } })

  const result = clickBar(f.actions, 'approve')

  assert.equal(result.ok, false)
  assert.equal(result.reason, REFUSAL_REASONS.TARGET)
  assert.equal(f.dispatches.length, 0)
  assert.deepEqual(f.fed, [], 'the command must never reach a tab the proposal was not addressed to')
  const model = f.service.model()
  assert.equal(model.refusal, 'target_not_allowed')
  assert.match(model.refusalMessage, new RegExp(OTHER_TAB))
  assert.match(model.refusalMessage, new RegExp(TAB))
})

test('a tab with no live shell refuses the click instead of claiming it ran', async (t) => {
  const f = await fixture(t, { canFeed: () => false })

  const result = clickBar(f.actions, 'approve')

  assert.equal(result.ok, false)
  assert.equal(result.reason, REFUSAL_REASONS.SHELL)
  assert.equal(f.dispatches.length, 0)
  assert.deepEqual(f.fed, [])
  // The state must not have moved to executing: the bar may not report 執行中 for a command that
  // never left the app.
  assert.equal(f.service.state(), 'proposed')
  assert.match(f.service.model().refusalMessage, /終端/)
  assert.match(HOST, /canFeed:\s*\(\)\s*=>\s*!!this\.session/)
})

test('a danger proposal refuses 批准 (confirm_code only) without throwing out of the click', async (t) => {
  const f = await fixture(t, { risk: 'danger' })

  // The transition throws for danger; a click handler that let it escape would be the same dead
  // button with a console error. It must come back as a refusal.
  const result = clickBar(f.actions, 'approve')

  assert.equal(result.ok, false)
  assert.equal(result.reason, REFUSAL_REASONS.STATE)
  assert.equal(f.dispatches.length, 0)
  assert.deepEqual(f.fed, [])
  assert.match(f.service.model().refusalMessage, /confirm_code|危險|danger/i)
})

// --------------------------------------------------------------------------- wiring

test('the pug binds both buttons to declared host handlers that run the shared actions', () => {
  const bindings = barBindings(PUG)
  assert.equal(bindings.approve, 'approveSmartSSH()', 'the bar\'s (approve) must reach approveSmartSSH()')
  assert.equal(bindings.reject, 'rejectSmartSSH()', 'the bar\'s (reject) must reach rejectSmartSSH()')

  // The bar's own buttons emit those outputs.
  assert.equal(emittedOutput(buttonClick(BAR, 'approve')), 'approve')
  assert.equal(emittedOutput(buttonClick(BAR, 'reject')), 'reject')

  // The host declares both handlers and delegates to the one actions object ...
  assert.match(HOST, /approveSmartSSH\s*\(\s*\)\s*:\s*\w+\s*\{[\s\S]{0,200}?this\.smartsshProposalActions\?\.approve\(\)/)
  assert.match(HOST, /rejectSmartSSH\s*\(\s*\)\s*:\s*\w+\s*\{[\s\S]{0,200}?this\.smartsshProposalActions\?\.reject\(\)/)
  // ... which was built from the very service the bar subscribes to, with the pty feed wired in.
  assert.match(HOST, /createProposalActions\(\{[\s\S]{0,400}?service:\s*this\.smartsshProposalService/)
  assert.match(HOST, /feed:\s*\(command:\s*string\)\s*=>\s*this\.sendInput\(command\s*\+\s*'\\r'\)/)
  // ... and the proposal's own relay target is what the allowlist compares against.
  assert.match(HOST, /this\.smartsshProposalTarget\s*=\s*\{[\s\S]{0,200}?tabId:/)
})

test('the guard refuses unarmed and unknown targets, and the sentence says which', () => {
  assert.deepEqual(approveGuard({ armed: false, state: 'proposed' }),
    { ok: false, reason: 'unarmed', message: refusalMessage('unarmed') })
  assert.equal(approveGuard({ armed: true, state: 'proposed' }).ok, false, 'an unknown target is not permission')
  assert.equal(approveGuard({ armed: true, state: 'proposed', target: { tabId: TAB, sessionId: SESSION }, own: { tabId: TAB, sessionId: SESSION } }).ok, true)
  assert.equal(approveGuard({ armed: true, state: 'executing', target: { tabId: TAB, sessionId: SESSION }, own: { tabId: TAB, sessionId: SESSION } }).reason, 'state_refused')
  assert.equal(targetAllowlist({ proposalTarget: { tabId: TAB }, own: { tabId: OTHER_TAB } }).reason, 'target_not_allowed')
  // A replaced session is a different target, even when the tab id still matches.
  assert.equal(targetAllowlist({ proposalTarget: { tabId: TAB, sessionId: 'old' }, own: { tabId: TAB, sessionId: 'new' } }).ok, false)
  assert.equal(targetAllowlist({ proposalTarget: { tabId: TAB, sessionId: SESSION }, own: { tabId: TAB, sessionId: SESSION } }).ok, true)
})

// --------------------------------------------------------------------------- mutants

test('mutant: deleting the (approve) binding turns this suite red', async (t) => {
  const f = await fixture(t)
  const mutated = PUG.replace("(approve)='approveSmartSSH()'", '')
  assert.notEqual(mutated, PUG, 'the mutation must actually change the pug')

  // The binding assertion fails ...
  assert.throws(() => barBindings(mutated), /no \(approve\) binding/)
  // ... and so does the click itself: this is the dead path, reproduced.
  assert.throws(() => clickBar(f.actions, 'approve', { pug: mutated }), /no \(approve\) binding/)
  assert.equal(f.dispatches.length, 0, 'the mutant must not dispatch anything')
  assert.deepEqual(f.fed, [])
})

test('mutant: a button that no longer emits, or a binding without a handler, turns this suite red', async (t) => {
  const f = await fixture(t)

  const noClick = BAR.replace('(click)="approve.emit()"', '(click)="approve"')
  assert.notEqual(noClick, BAR)
  assert.throws(() => clickBar(f.actions, 'approve', { bar: noClick }), /not a component output emit/)

  const wrongHandler = PUG.replace("(approve)='approveSmartSSH()'", "(approve)='approveSomethingElse()'")
  assert.notEqual(wrongHandler, PUG)
  assert.throws(() => clickBar(f.actions, 'approve', { pug: wrongHandler }), /no component method provides/)

  const noHandlerDecl = HOST.replace(/^\s*approveSmartSSH\s*\(\s*\)/m, '    approveSmartSSHOld ()')
  assert.notEqual(noHandlerDecl, HOST)
  assert.throws(() => clickBar(f.actions, 'approve', { host: noHandlerDecl }), /does not declare approveSmartSSH/)

  assert.equal(f.dispatches.length, 0)
  assert.deepEqual(f.fed, [])
})
