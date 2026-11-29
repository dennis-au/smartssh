// contract: v60
// smartssh/verify/approve-terminal-state.test.mjs — the bar must END, not linger (t_e08d1bf0).
//
// The defect this file pins, as the operator saw it: 批准 worked (the command really ran on the target
// machine), but afterwards the proposal bar stayed on screen with the same proposal — and the same
// id could be approved again, so the command ran a second time. A dead 收 button made it permanent:
// the bar reached `exited`, nothing could close it, and every later proposal was answered
// `{queued:false, reason:'busy'}`.
//
// The verdict is taken from the MODEL, never from pixels. 1.0.251's bar turns `data-state: executing`
// after an approval while the proposal text is byte-identical to before, so a screenshot read says
// "still showing 批准" when the real state is "running". Every assertion below reads
// `section.smartssh-bar`'s `data-state`, `data-terminal`, `canApprove`, and the button labels the
// shipped template would render for that control set.
//
//   (a) the same proposalId dispatched twice -> the second refusal is `already_dispatched`,
//       dispatch count stays 1 and the shell sees the bytes once;
//   (b) after the command finishes the bar model reports a terminal outcome in {executed, dismissed};
//   (c) after the approval canApprove === false and no 批准 control exists in the model;
//   (d) 批准 -> 收 -> the next proposal can mount (the busy-bar regression);
//   (e) 唔好 is terminal in exactly the same way;
//   (f) the model cannot express a terminal outcome beside an approve control.
//
// Mutants run for real: this file spawns a child run of itself against a mutated source tree and
// requires that run to FAIL. A mutant that is only described in a comment proves nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '@xterm/headless'

import { createProposalService } from '../app/proposalService.mjs'
import { createProposalActions, REFUSAL_REASONS } from '../app/barActions.mjs'
import { createRelayBridge } from '../app/relayBridge.mjs'
import { createRelayClient } from '../app/relayClient.mjs'
import { createRelay } from '../relay/server.mjs'
import { createStore } from '../relay/state.mjs'
import { barModel, clockTime, statusLine } from '../core/barModel.mjs'

const { Terminal } = pkg

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
/** A child run of this same file: it asserts the spec against whatever source tree is on disk. */
const CHILD = process.env.SMARTSSH_APPROVE_SPEC_CHILD === '1'

const TOKEN = 'approve-terminal-state-relay-token'
// The learned prompt terminator (what an armed session is armed with), never the relay bearer token.
const PROMPT_TOKEN = '$ '
const PROMPT = '\x1b[32mhermes@srv:~$\x1b[0m '
const TAB = 'tab-terminal'
const SESSION = 'session-terminal'
const COMMAND = 'echo M26_APPROVE_PROOF_1'
const NEXT_COMMAND = 'echo M26_NEXT_PROOF'

const BAR = readFileSync(new URL('../../tabby-terminal/src/components/smartsshBar.component.ts', import.meta.url), 'utf8')
const PUG = readFileSync(new URL('../../tabby-terminal/src/components/baseTerminalTab.component.pug', import.meta.url), 'utf8')
const HOST = readFileSync(new URL('../../tabby-terminal/src/api/baseTerminalTab.component.ts', import.meta.url), 'utf8')

const write = (term, text) => new Promise(resolveOf => term.write(text, resolveOf))

// --------------------------------------------------------------------------- the shipped templates

/**
 * The labels the bar would actually render for a model's control set, read out of the shipped
 * template. "No 批准 button" has to be an assertion about what the template emits for those controls,
 * not about a list the test made up.
 * @param {string} templateText  smartsshBar.component.ts
 * @param {string[]} controls    model.controls
 * @returns {{control: string, label: string}[]}
 */
function renderedButtons (templateText, controls) {
  const out = []
  const button = /<button[^>]*\*ngIf="has\('([a-z_]+)'\)"[^>]*>([\s\S]*?)<\/button>/g
  let match
  while ((match = button.exec(templateText)) !== null) {
    const control = match[1]
    if (!controls.includes(control)) continue
    const label = match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    out.push({ control, label })
  }
  return out
}

/** The labels of every button the bar template declares, whatever the model allows. */
function declaredControls (templateText) {
  const out = []
  const button = /<button[^>]*\*ngIf="has\('([a-z_]+)'\)"/g
  let match
  while ((match = button.exec(templateText)) !== null) out.push(match[1])
  return out
}

/** `smartssh-bar( ... )`'s bindings, read out of the shipped pug (same rule approve-binding uses). */
function barBindings (pugText) {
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
  return { block, approve: binding('approve'), reject: binding('reject'), dismiss: binding('dismiss') }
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

function fakeClock (start = 1795893000000) {
  let t = start
  return { now: () => t, advance (ms) { t += ms; return t }, set (v) { t = v; return t } }
}

const quietTick = (service, clock, ms = 200) => { clock.advance(ms); return service.tick() }

const waitFor = async (predicate, { ms = 3000, step = 10 } = {}) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolveOf => setTimeout(resolveOf, step))
  }
  return predicate()
}

/**
 * The app's real wiring minus the DOM: a real xterm buffer, the real proposal service, the real
 * relay bridge, and — for the approval case — a real relay v2 server so "dispatch count" is a fact
 * about HTTP requests, not a spy array the test invented.
 */
async function fixture (t, { realRelay = true } = {}) {
  const term = new Terminal({ cols: 100, rows: 8, allowProposedApi: true })
  await write(term, PROMPT)
  t.after(() => term.dispose())

  const clock = fakeClock()
  const service = createProposalService({
    buffer: () => reader(term),
    token: { token: '', tokenTrusted: false },
    clock,
    intervalMs: 0,
    schedule: false,
    quietMs: 150,
    autoRun: 'off',
    metrics: false,
  })
  t.after(() => service.stop())
  service.setToken({ token: PROMPT_TOKEN, tokenTrusted: true })
  service.tick()
  assert.equal(service.armed(), true)
  assert.equal(service.gate().gate, 'clean', `gate must be clean, got ${service.gate().reason}`)

  const fed = []
  const recorded = []
  const dispatches = []
  let store = null
  let dispatchRequests = () => 0
  let client
  let id

  if (realRelay) {
    const previousToken = process.env.RELAY_TOKEN
    const previousDev = process.env.RELAY_DEV
    delete process.env.RELAY_DEV
    process.env.RELAY_TOKEN = TOKEN
    store = createStore()
    const server = createRelay({ store })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseUrl = `http://127.0.0.1:${server.address().port}`
    t.after(() => new Promise((resolveOf, reject) => {
      server.close(error => error ? reject(error) : resolveOf())
      server.closeAllConnections()
      if (previousToken === undefined) delete process.env.RELAY_TOKEN
      else process.env.RELAY_TOKEN = previousToken
      if (previousDev !== undefined) process.env.RELAY_DEV = previousDev
    }))
    const http = []
    const fetchImpl = async (url, init = {}) => {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      http.push({ method: init.method ?? 'GET', path: new URL(String(url)).pathname, body })
      return fetch(url, init)
    }
    const real = createRelayClient({ baseUrl, token: TOKEN, timeoutMs: 2000, fetchImpl })
    client = {
      ...real,
      dispatch: (args) => { dispatches.push(args); return real.dispatch(args) },
    }
    // The count the card asks about: how many times the app asked the relay to run something.
    dispatchRequests = () => http.filter(row => /dispatch/.test(row.path)).length
    id = store.createProposal({ tab_id: TAB, session_id: SESSION, risk: 'write', command: COMMAND, why: 'terminal' }).body.proposal_id
  } else {
    // The reject/terminal paths never need the wire; a stub keeps them deterministic and offline.
    client = {
      dispatch: async (args) => { dispatches.push(args); return { replay: false } },
      getProposal: async () => ({ status: 'proposed' }),
      rejectProposal: async () => ({ status: 'rejected' }),
    }
    id = 'prop-local-1'
  }

  const mount = (proposalId = id, command = COMMAND) => {
    const queued = service.propose({ command, risk: 'write', why: 'terminal', proposalId })
    quietTick(service, clock)
    return queued
  }

  mount()

  const bridge = createRelayBridge({
    service,
    client,
    config: { configured: true, cause: '' },
    proposalId: id,
    tabId: TAB,
    sessionId: SESSION,
    commandId: () => 'command-terminal-1',
  })
  bridge.start()
  t.after(() => bridge.stop())

  const actions = createProposalActions({
    service,
    proposalId: () => id,
    target: () => ({ proposalId: id, tabId: TAB, sessionId: SESSION }),
    own: () => ({ tabId: TAB, sessionId: SESSION }),
    canFeed: () => true,
    feed: command => fed.push(command),
    record: entry => recorded.push(entry),
    clock,
  })

  return {
    term, service, clock, bridge, actions, id, fed, recorded, dispatches, store,
    dispatchRequests, mount,
  }
}

/** Approve the mounted proposal and let the command "finish" (echo + output + prompt back). */
async function approveAndFinish (f) {
  const result = f.actions.approve()
  assert.equal(result.ok, true, `the 批准 click must execute, got ${JSON.stringify(result)}`)
  assert.equal(result.outcome, 'dispatched')
  // The host announces the feed to the settler in the same call (sendInput). Without it the settler
  // would never see the command's echo and the bar would sit in executing for ever.
  f.service.noteFeed()
  await write(f.term, `${COMMAND}\r\nM26_APPROVE_PROOF_1\r\nSun Nov 29 09:49:30 AM UTC 2026\r\n${PROMPT}`)
  f.service.tick()
  quietTick(f.service, f.clock)
  return result
}

// --------------------------------------------------------------------------- (b)(c) terminal state

test('after 批准 and completion the bar reports 已執行, loses 批准, and canApprove is false', async (t) => {
  const f = await fixture(t)
  const before = f.service.model()
  assert.equal(before.attrs['data-state'], 'proposed')
  assert.equal(before.canApprove, true)
  const liveButtons = renderedButtons(BAR, before.controls)
  assert.ok(liveButtons.some(b => b.control === 'approve' && /批准/.test(b.label)),
    `a live proposal renders 批准, got ${JSON.stringify(liveButtons)}`)
  assert.equal(before.statusLine, '', 'a live proposal has no terminal summary')
  assert.equal(before.terminal, '')
  assert.equal(before.attrs['data-terminal'], '')

  await approveAndFinish(f)

  const after = f.service.model()
  // (b) the model reports a terminal outcome from the contract's own set.
  assert.ok(['executed', 'dismissed'].includes(after.terminal),
    `a finished bar must report a terminal outcome, got ${JSON.stringify(after.terminal)} (state=${after.state})`)
  assert.equal(after.terminal, 'executed', 'the command ran, so the outcome is executed')
  assert.equal(after.attrs['data-terminal'], 'executed', 'the DOM attribute must carry the same outcome')
  assert.equal(after.attrs['data-state'], 'exited', 'the terminal state is reached, not left at executing')

  // The readout names the outcome AND the wall clock of the dispatch: 已執行 · HH:MM:SS.
  const expectedTime = clockTime(f.service.dispatchedAt())
  assert.match(expectedTime, /^\d{2}:\d{2}:\d{2}$/, 'dispatchedAt must be a clock reading')
  assert.equal(after.statusLine, `已執行 · ${expectedTime}`)

  // (c) no approve control survives — in the model, and therefore in the shipped template.
  assert.equal(after.canApprove, false)
  assert.ok(!after.controls.includes('approve'), `controls=${JSON.stringify(after.controls)}`)
  const rendered = renderedButtons(BAR, after.controls)
  assert.deepEqual(rendered.map(b => b.control), ['dismiss'],
    `a finished bar may offer only 收, got ${JSON.stringify(rendered)}`)
  for (const button of rendered) {
    assert.doesNotMatch(button.label, /批准|Approve/, `a finished bar rendered a pressable ${button.label}`)
  }
  // And the template really does gate 批准 on the control set (otherwise the check above is vacuous).
  assert.ok(declaredControls(BAR).includes('approve'),
    'the bar template no longer declares an approve button, so "no 批准 rendered" would be trivial')
})

test('the same proposalId cannot be dispatched twice: refused already_dispatched, one feed, one dispatch', async (t) => {
  const f = await fixture(t)
  await approveAndFinish(f)
  assert.ok(await waitFor(() => f.dispatchRequests() === 1), 'the first approval must reach the relay once')
  assert.deepEqual(f.fed, [`${COMMAND}\r`], 'the shell must receive the command exactly once')

  // (a) a second 批准 on the same proposal.
  const second = f.actions.approve()
  assert.equal(second.ok, false, `a second approval must be refused, got ${JSON.stringify(second)}`)
  assert.equal(second.reason, REFUSAL_REASONS.ALREADY_DISPATCHED,
    `the refusal must name already_dispatched, got ${second.reason}`)
  // The operator reads a sentence, and the bar keeps the stable code for the probe.
  assert.match(second.message, /已經執行過/)
  assert.equal(f.service.model().refusal, 'already_dispatched', 'the bar must render the refusal code')
  assert.equal(f.service.dispatchedAt() > 0, true, 'the first dispatch keeps its clock reading')

  // The dispatch count and the bytes both stay at one.
  await new Promise(resolveOf => setTimeout(resolveOf, 50))
  assert.equal(f.dispatchRequests(), 1, 'the relay must not be asked to run it twice')
  assert.equal(f.fed.length, 1, 'the shell must not receive the command twice')
  assert.equal(f.service.state(), 'exited', 'the bar stays in its terminal state after the refusal')

  // The last record is the refusal, not a second dispatch.
  const last = f.actions.last()
  assert.equal(last.action, 'approve')
  assert.equal(last.outcome, 'refused')
  assert.equal(last.reason, 'already_dispatched')
})

test('a re-delivered proposalId is refused at propose() and never re-mounts the bar', async (t) => {
  const f = await fixture(t)
  await approveAndFinish(f)
  assert.equal(f.service.state(), 'exited')

  // The relay (or a reconnect) hands back the proposal it has already had executed.
  const replay = f.service.propose({ command: COMMAND, risk: 'write', why: 'terminal', proposalId: f.id })
  assert.equal(replay.queued, false, `a dispatched proposal must not be queued again, got ${JSON.stringify(replay)}`)
  assert.equal(replay.reason, 'already_dispatched')
  quietTick(f.service, f.clock)
  assert.equal(f.service.state(), 'exited', 'the re-delivered proposal must not replace the terminal bar')
  assert.equal(f.service.model().command, COMMAND)
  assert.equal(f.service.model().canApprove, false, 'a re-delivery must never produce a fresh 批准')
  assert.equal(f.fed.length, 1, 'still exactly one feed to the shell')
})

// --------------------------------------------------------------------------- (d) dismiss -> next

test('after 批准, 收 clears the bar and the next proposal can mount (the busy-bar regression)', async (t) => {
  const f = await fixture(t)
  await approveAndFinish(f)
  assert.equal(f.service.state(), 'exited')

  // The shipped defect, reproduced: while the finished bar cannot be closed, the next proposal is
  // answered {queued:false, reason:'busy'} — and the relay would go on believing it was delivered.
  const blocked = f.service.propose({ command: NEXT_COMMAND, risk: 'write', why: 'next', proposalId: 'prop-next' })
  assert.deepEqual(blocked, { queued: false, reason: 'busy', state: 'exited' })

  // 收. This is the button that had no listener in 1.0.251.
  const dismissed = f.actions.dismiss()
  assert.equal(dismissed.ok, true, `收 must clear the bar, got ${JSON.stringify(dismissed)}`)
  assert.equal(dismissed.outcome, 'cleared')
  assert.equal(f.service.state(), null, 'the bar unmounts')
  assert.equal(f.service.model(), null)
  const last = f.service.lastTerminal()
  assert.equal(last.outcome, 'executed', 'the cleared bar still records that the command ran')
  assert.equal(last.proposalId, f.id)

  // The next proposal is accepted, and it mounts with a fresh 批准.
  const next = f.service.propose({ command: NEXT_COMMAND, risk: 'write', why: 'next', proposalId: 'prop-next' })
  assert.equal(next.queued, true, `the next proposal must be accepted, got ${JSON.stringify(next)}`)
  quietTick(f.service, f.clock)
  const model = f.service.model()
  assert.equal(model.state, 'proposed')
  assert.equal(model.canApprove, true)
  assert.ok(renderedButtons(BAR, model.controls).some(b => b.control === 'approve'),
    'the next proposal must render 批准 again')
  assert.equal(model.statusLine, '', 'a new proposal carries no previous outcome')
})

test('the shipped templates bind 收 to a host handler: the dead-button half of the defect', async () => {
  const bindings = barBindings(PUG)
  assert.ok(bindings.dismiss, 'smartssh-bar has no (dismiss) binding: 收 is a dead button')
  const call = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(bindings.dismiss)
  assert.ok(call, `(dismiss)='${bindings.dismiss}' is not a host method call`)
  assert.match(HOST, new RegExp(`^\\s*${call[1]}\\s*\\(\\s*\\)`, 'm'),
    `baseTerminalTab.component.ts does not declare ${call[1]}()`)
  assert.match(HOST, /dismissSmartSSH\s*\(\)[^{]*\{[\s\S]{0,200}?smartsshProposalActions\?\.dismiss\(\)/,
    'dismissSmartSSH() must reach the actions module, not just exist')

  // Reverse mutant: the pre-fix pug, with the binding removed, must fail the same assertions.
  const stripped = PUG.replace(/, \(dismiss\)='[^']*'/, '')
  assert.notEqual(stripped, PUG, 'the mutant must actually change the template')
  assert.equal(barBindings(stripped).dismiss, '', 'a bar without (dismiss) must report no binding')
  assert.throws(() => {
    if (!barBindings(stripped).dismiss) throw new Error('no (dismiss) binding')
  }, /no \(dismiss\) binding/)
})

// --------------------------------------------------------------------------- (e) reject is terminal

test('唔好 is terminal too: no 批准, 已拒絕 readout, and 收 clears it', async (t) => {
  const f = await fixture(t, { realRelay: false })
  assert.equal(f.service.state(), 'proposed')

  const rejected = f.actions.reject()
  assert.equal(rejected.ok, true, `唔好 must be accepted, got ${JSON.stringify(rejected)}`)
  assert.equal(f.service.state(), 'rejected')

  const model = f.service.model()
  assert.equal(model.canApprove, false, 'a rejected proposal cannot be approved')
  assert.ok(!model.controls.includes('approve'))
  assert.deepEqual(renderedButtons(BAR, model.controls).map(b => b.control).sort(), ['ask_again', 'dismiss'])
  for (const button of renderedButtons(BAR, model.controls)) {
    assert.doesNotMatch(button.label, /批准|Approve/)
  }
  assert.match(model.statusLine, /^已拒絕( · \d{2}:\d{2}:\d{2})?$/, `got ${JSON.stringify(model.statusLine)}`)

  // And the same id cannot be approved after a reject either — it is finished, not pending.
  const approveAfter = f.actions.approve()
  assert.equal(approveAfter.ok, false)
  assert.equal(approveAfter.reason, REFUSAL_REASONS.STATE, 'rejected is finished: the state refuses')

  const cleared = f.actions.dismiss()
  assert.equal(cleared.ok, true)
  assert.equal(f.service.state(), null)
  assert.equal(f.service.lastTerminal().outcome, 'dismissed', 'a rejected proposal never ran')
})

// --------------------------------------------------------------------------- (f) the model rule

test('the model cannot carry a terminal outcome beside an approve control', () => {
  const clean = { gate: { gate: 'clean', reason: 'clean' }, risk: 'write', autoRun: 'off' }
  // A terminal outcome on a state that can still approve is the defect, expressed as a model.
  assert.throws(() => barModel({ ...clean, state: 'proposed', terminal: 'executed' }),
    /requires a finished state/)
  // And the approve control can never survive alongside it, even on a finished state.
  const exited = barModel({ ...clean, state: 'exited', terminal: 'executed' })
  assert.equal(exited.canApprove, false)
  assert.equal(exited.attrs['data-terminal'], 'executed')
  assert.equal(exited.terminal, 'executed')
  // An unknown outcome is not rendered as one.
  assert.equal(barModel({ ...clean, state: 'exited', terminal: 'nonsense' }).terminal, '')
  // The sentence is the service's, and it always names what happened.
  assert.equal(statusLine({ state: 'exited', terminal: 'executed', at: 1795893000000 }),
    `已執行 · ${clockTime(1795893000000)}`)
  assert.equal(statusLine({ state: 'proposed' }), '')
})

// --------------------------------------------------------------------------- mutants (really run)

/** Run this file's non-mutant tests in a fresh process, against whatever is on disk. */
function runChildSpec () {
  return new Promise((resolveOf, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: ROOT,
      env: { ...process.env, SMARTSSH_APPROVE_SPEC_CHILD: '1' },
      timeout: 180_000,
    })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    child.on('error', reject)
    child.on('close', code => resolveOf({ code, out }))
  })
}

/**
 * Apply a text mutation to a shipped file, run the spec against it, restore the file.
 * The restore happens in a finally block AND the restored bytes are compared, so a crash cannot
 * leave a mutated product file behind (that would be worse than a red test).
 * @param {string} relPath          repo-relative product file
 * @param {(text: string) => string} mutate
 * @param {RegExp} expectInChild    the failing assertion this mutant must reach
 */
async function mutantMustFail (t, relPath, mutate, expectInChild) {
  const path = join(ROOT, relPath)
  const original = readFileSync(path, 'utf8')
  const mutated = mutate(original)
  assert.notEqual(mutated, original, `the mutant did not change ${relPath}: the guard would be vacuous`)
  writeFileSync(path, mutated)
  let result
  try {
    result = await runChildSpec()
  } finally {
    writeFileSync(path, original)
    assert.equal(readFileSync(path, 'utf8'), original, `${relPath} was not restored`)
  }
  assert.notEqual(result.code, 0,
    `the spec must go red when this mutant is applied to ${relPath}, but it exited 0`)
  assert.match(result.out, expectInChild,
    `the mutant run failed, but not on the assertion it targets (${expectInChild}):\n${result.out.slice(-2000)}`)
}

if (!CHILD) {
  test('mutant: canApprove always true turns this spec red', async (t) => {
    await mutantMustFail(t, 'smartssh/core/barModel.mjs',
      text => text.replace('canApprove: controls.includes(\'approve\'),', 'canApprove: true,'),
      /must report a terminal outcome|canApprove|a finished bar may offer only/)
  })

  test('mutant: an approval that is never recorded turns this spec red', async (t) => {
    await mutantMustFail(t, 'smartssh/app/proposalService.mjs',
      text => text.replace('if (key.length > 0) dispatchedIds.add(key)', 'void key // mutant: forget it'),
      /already_dispatched|must not be queued again/)
  })

  test('mutant: a bar that keeps its 批准 in a finished state turns this spec red', async (t) => {
    // The defect itself: `exited` offers 批准 again. Nothing else about the terminal state changes,
    // so only an assertion that the finished bar has no approve control can catch this.
    await mutantMustFail(t, 'smartssh/core/barModel.mjs',
      text => text.replace("  exited: ['dismiss'],", "  exited: ['approve', 'dismiss'],"),
      /may offer only|canApprove|must not offer approve/)
  })
}
