// contract: v60
// escape-skip.test.mjs — UAT v1.0.256 G7: Esc with the cursor in the terminal must skip a pending
// proposal, through the same path as the 略過 button, and must not turn into a vim-aware accident.
//
// The UAT fact this pins: ① 按「略過」掣 → state=rejected, relay rejection_reason=user_rejected ✓;
// ② 焦點在終端機時按 Esc → bar 仍 state=proposed, relay 仍 status=proposed ✗.
//
// Three things are asserted, and each has a mutant:
//   * the decision (pure): proposed + reject control -> 略過; no bar / no control / executing -> null,
//     so Esc still reaches vim in every other state;
//   * one dispatch per proposal: a second Escape (a held key, a repeated event) is ignored;
//   * the wiring: the terminal binds keydown, the component imports this module, and the bar shows
//     the 「Esc＝略過」hint — plus the approve path is untouched by any of it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ESCAPE_KEY, createEscapeSkip, escapeAction, escapeHint } from '../core/escapeSkip.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(REPO, path), 'utf8').replace(/\r\n/g, '\n')

const proposed = { state: 'proposed', controls: ['approve', 'reject', 'expand'], proposalId: 'p-1' }
const keyEvent = (overrides = {}) => ({ key: ESCAPE_KEY, defaultPrevented: false, isComposing: false, ...overrides })

test('Esc means 略過 exactly when the bar offers 略過', () => {
  assert.equal(escapeAction({ model: proposed }), 'reject')
  assert.equal(escapeAction({ model: { state: 'proposed', controls: ['approve'] } }), null,
    'no reject control, no skip — the decision follows barModel(), not a guess')
  assert.equal(escapeAction({ model: { state: 'executing', controls: ['ctrl_c'] } }), null,
    'a running command is not skippable with Esc')
  assert.equal(escapeAction({ model: null }), null, 'no bar: Esc belongs to the terminal (vim)')
  assert.equal(escapeAction({}), null)
  assert.equal(escapeAction({ model: { state: 'rejected', controls: ['dismiss', 'ask_again'] } }), 'dismiss',
    'a finished bar is closed by Esc, like 收')
  assert.equal(escapeHint(proposed), 'Esc＝略過')
  assert.equal(escapeHint({ state: 'executing', controls: ['ctrl_c'] }), '', 'no hint when Esc does nothing')
})

test('the hotkey and the button share one path, and one proposal is skipped once', () => {
  const calls = []
  const events = []
  let model = proposed
  const skip = createEscapeSkip({
    getModel: () => model,
    reject: () => calls.push('reject'),
    dismiss: () => calls.push('dismiss'),
    onEvent: event => events.push(event),
  })

  assert.equal(skip.handle(keyEvent()), true, 'the first Esc is consumed')
  assert.deepEqual(calls, ['reject'], 'Esc goes through the same reject() the button calls')
  // A held/repeated Escape must not dispatch again.
  assert.equal(skip.handle(keyEvent()), false)
  assert.equal(skip.handle(keyEvent()), false)
  assert.deepEqual(calls, ['reject'], 'the relay must not receive a second reject for one proposal')
  assert.ok(events.some(event => event.type === 'ignored' && event.reason === 'already_handled'))

  // The bar moves on to `rejected`: Esc now closes it, once.
  model = { state: 'rejected', controls: ['dismiss', 'ask_again'], proposalId: 'p-1' }
  assert.equal(skip.handle(keyEvent()), true)
  assert.equal(skip.handle(keyEvent()), false)
  assert.deepEqual(calls, ['reject', 'dismiss'])
})

test('Esc is handed back untouched when there is nothing to skip (vim keeps working)', () => {
  const calls = []
  let model = null
  const skip = createEscapeSkip({ getModel: () => model, reject: () => calls.push('reject') })
  assert.equal(skip.handle(keyEvent()), false, 'no bar: not consumed')
  model = { state: 'executing', controls: ['ctrl_c'] }
  assert.equal(skip.handle(keyEvent()), false, 'a running command: not consumed')
  assert.deepEqual(calls, [])
  // Non-Esc keys and already-handled events are never touched.
  assert.equal(skip.handle({ key: 'a' }), false)
  model = proposed
  assert.equal(skip.handle(keyEvent({ defaultPrevented: true })), false, 'someone else handled it')
  assert.equal(skip.handle(keyEvent({ isComposing: true })), false, 'an IME composition is not a skip')
  assert.deepEqual(calls, [])
})

test('the terminal binds keydown and routes it through this module', () => {
  const pug = read('tabby-terminal/src/components/baseTerminalTab.component.pug')
  assert.match(pug, /\(keydown\)='onSmartSSHKeydown\(\$event\)'/,
    'the terminal content must listen for keydown, or Esc never reaches the bar')
  const ts = read('tabby-terminal/src/api/baseTerminalTab.component.ts')
  assert.match(ts, /from '\.\.\/\.\.\/\.\.\/smartssh\/core\/escapeSkip\.mjs'/, 'the component must import the decision')
  assert.match(ts, /onSmartSSHKeydown\s*\(/, 'the keydown handler must exist')
  assert.match(ts, /createEscapeSkip\(/, 'the handler must use the latching skip helper')
  assert.match(ts, /rejectSmartSSH\(\)/, 'the skip must call the button path, not a second dispatch')
})

test('the bar tells the user that Esc is 略過', () => {
  const bar = read('tabby-terminal/src/components/smartsshBar.component.ts')
  assert.match(bar, /Esc＝略過|escapeHint/, 'the bar must carry the 「Esc＝略過」 hint')
})

test('the approve path is untouched by the Esc work', () => {
  const ts = read('tabby-terminal/src/api/baseTerminalTab.component.ts')
  const approve = /approveSmartSSH\s*\([^)]*\)\s*:\s*[^{]*\{[\s\S]{0,600}?\n    \}/.exec(ts)
  assert.ok(approve, 'approveSmartSSH must still exist')
  assert.doesNotMatch(approve[0], /escapeAction|Escape/, 'Esc must never reach the approve path')
  const pug = read('tabby-terminal/src/components/baseTerminalTab.component.pug')
  assert.match(pug, /\(approve\)='approveSmartSSH\(\)'/, 'the approve binding must be unchanged')
})
