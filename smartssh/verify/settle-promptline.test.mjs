// contract: v57
// smartssh/verify/settle-promptline.test.mjs — the settler must settle on a prompt it can SEE, not
// on a screen that happens to change again.
//
// t_6f9ae800 (VM 210, v1.0.249 / sha256 6EC8EF48…, real relay v2): after the second agreeing sample
// armed the session, the gate stayed `settling / no_prompt_line` for the next ten one-second metrics
// samples (t1..t10 identical) although the prompt was on screen and `isAtPrompt` read it clean the
// whole time. Sending one more Enter fixed it, which is not a remedy a user should need.
//
// Root cause (proposalService#tick): the settler was told about a prompt line only when the
// viewport/cursor digest changed, and `digest` does not include the token or its trust. In the armed
// run the prompt was drawn while the token was still untrusted (digest changed, gate prompt_dirty),
// so the moment trust arrived — same screen, same digest — no tick ever reported a prompt line and
// `sawPromptAfterFeed` stayed false for ever. The gate then reports `clean` while the settler reports
// `settling/no_prompt_line`, and the bar cannot leave `settling`.
//
// Decisions pinned here (product, t_6f9ae800):
//
//   D1  The prompt-line observation is independent of the output digest. A tick whose gate reads
//       `clean` reports a prompt line even when nothing on screen moved; the observation must not
//       restart the quiet window (otherwise a static clean prompt would read `output_active` for
//       ever). Gate (a) — "the feed produced output" — stays digest-driven: the prompt that was
//       already on screen before the feed is NOT evidence that the echo came back.
//
//   D2  `settling` has no wall-clock cap. It is released by evidence, not by a timer: clean gate +
//       quiet window since the last real output. A cap is fail-open (a silent ten-minute build would
//       read as clean), so `awaiting_echo` with no echo stays `awaiting_echo` for as long as it
//       takes and `cancel` is the way out. Consequence to keep: a busy terminal can hold a queued
//       proposal back for any length of time; it must never be released by elapsed time.
//
//   D3  `settling` is left for `proposed` when the bar is waiting for the terminal to be free (a
//       queued proposal), and for `exited` only after a command was actually fed. `exited` with a
//       null exit code and an empty command — a proposal that never ran — is a defect, not a state.
//
// Every case runs against a real @xterm/headless buffer fed real ANSI bytes; no product module is
// stubbed, and the prompt token is never printed by this file.
import test from 'node:test'
import assert from 'node:assert/strict'
import pkg from '@xterm/headless'

import { createProposalService } from '../app/proposalService.mjs'

const { Terminal } = pkg

const PROMPT = '\x1b[32mhermes@srv:~$\x1b[0m '
const TOKEN = '$ '
const QUIET_MS = 150

const write = (term, text) => new Promise(resolve => term.write(text, resolve))

const head = (cols = 80, rows = 6) => new Terminal({ cols, rows, allowProposedApi: true })

/** The injectable buffer reader, backed by a real xterm buffer. */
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
    getLine (y) { return active().getLine(y) },
  }
}

function fakeClock (start = 1000) {
  let t = start
  return { now: () => t, advance (ms) { t += ms; return t } }
}

function harness (term, { tokenTrusted = true } = {}) {
  const clock = fakeClock()
  const service = createProposalService({
    buffer: () => reader(term),
    token: { token: TOKEN, tokenTrusted },
    clock,
    intervalMs: 0,
    schedule: false,
    quietMs: QUIET_MS,
    autoRun: 'off',
  })
  const models = []
  service.subscribe(model => { if (model) models.push(model) })
  return { service, clock, models }
}

const gateOf = service => `${service.gate().gate}/${service.gate().reason}`

// ------------------------------------------------------------------ D1: prompt seen, screen static
test('D1: a prompt drawn while the token was untrusted settles as soon as trust arrives (digest unchanged)', async () => {
  const term = head()
  await write(term, PROMPT)
  const { service, clock } = harness(term, { tokenTrusted: false })
  service.tick()
  assert.equal(gateOf(service), 'prompt_dirty/token_untrusted', 'precondition: unarmed')

  service.noteFeed()                             // the operator pressed Enter
  await write(term, 'echo AFTER_ARM\r\n')        // the pty echoes the typed line
  service.tick()
  await write(term, 'AFTER_ARM\r\n' + PROMPT)    // output, then a fresh prompt line
  service.tick()
  assert.equal(gateOf(service), 'prompt_dirty/token_untrusted', 'the prompt is drawn but still unarmed')

  service.setToken({ token: TOKEN, tokenTrusted: true })   // relay push: second agreeing sample
  // From here nothing on screen changes: the digest is identical on every tick, exactly like the
  // VM's metrics timeline.
  const timeline = []
  for (let i = 0; i < 10; i++) {
    clock.advance(1000)
    service.tick()
    timeline.push(gateOf(service))
  }
  assert.deepEqual(timeline, Array(10).fill('clean/clean'),
    `armed with a static, clean prompt on screen: all ten 1 s samples must read clean (t1..t10), got ${timeline.join(' ')}`)
})

test('D1: reporting a prompt line does not restart the quiet window', async () => {
  const term = head()
  await write(term, PROMPT)
  const { service, clock } = harness(term)
  service.tick()
  service.noteFeed()
  await write(term, 'echo hi\r\nhi\r\n' + PROMPT)
  service.tick()
  clock.advance(40)
  service.tick()
  assert.equal(gateOf(service), 'settling/output_active', '40 ms after the output arrived it is still hot')
  clock.advance(120)                             // 160 ms since the last real output
  service.tick()
  assert.equal(gateOf(service), 'clean/clean',
    'a prompt observation must not move the quiet window: 160 ms after the output the gate is clean')
})

test('D1 keeps gate (a): the prompt that was already on screen is not the echo coming back', async () => {
  const term = head()
  await write(term, PROMPT)
  const { service, clock } = harness(term)
  service.tick()
  assert.equal(gateOf(service), 'clean/clean', 'precondition: armed, clean, quiet')

  service.noteFeed()                             // Enter, and the pty says nothing at all
  for (let i = 0; i < 6; i++) {
    clock.advance(1000)
    service.tick()
    assert.equal(gateOf(service), 'settling/awaiting_echo',
      'a clean prompt visible before the feed can never stand in for output after it (fail-closed)')
  }
})

// ------------------------------------------------------------------ D3: settling has two owners
test('D3: a proposal queued while the terminal is busy starts when the gate goes clean — never "exited"', async () => {
  const term = head()
  await write(term, PROMPT)
  const { service, clock, models } = harness(term)
  service.tick()
  service.noteFeed()
  await write(term, 'sleep 5\r\n')
  service.tick()
  assert.deepEqual(service.propose({ command: 'ls -la', risk: 'read' }), { queued: true })

  // The command finished and the prompt is back, but the output is still hot: the bar waits.
  await write(term, 'some output\r\n' + PROMPT)
  service.tick()
  assert.equal(gateOf(service), 'settling/output_active')
  assert.equal(service.state(), 'settling', 'waiting for the terminal is a visible state')
  assert.deepEqual(service.model().controls, ['cancel'])

  clock.advance(400)
  service.tick()
  assert.equal(gateOf(service), 'clean/clean')
  assert.equal(service.state(), 'proposed', 'the queued proposal must start, not be dropped')
  assert.equal(service.model().command, 'ls -la')
  assert.deepEqual(service.model().controls, ['approve', 'reject', 'expand'])
  assert.ok(!models.some(m => m.state === 'exited'),
    'exited means "a command ran"; no command was ever fed for this proposal')
})

test('D3: after a dispatch, settling still exits with the exit code', async () => {
  const term = head()
  await write(term, PROMPT)
  const { service, clock } = harness(term)
  service.tick()
  service.propose({ command: 'echo hi', risk: 'read' })
  clock.advance(400)
  service.tick()
  assert.equal(service.state(), 'proposed')
  assert.equal(service.approve(), 'executing')
  service.noteFeed()
  await write(term, 'echo hi\r\nhi\r\n' + PROMPT)
  service.noteExit(0)
  service.tick()
  assert.equal(gateOf(service), 'settling/output_active')
  clock.advance(400)
  service.tick()
  assert.equal(service.state(), 'exited', 'a fed command is the only way to exited')
  assert.equal(service.model().exitCode, 0)
  assert.deepEqual(service.model().controls, ['dismiss'])
})

// ------------------------------------------------------------------ D2: released by evidence only
test('D2: a busy terminal holds a queued proposal back indefinitely — no wall-clock cap, no auto-run', async () => {
  const term = head()
  await write(term, PROMPT)
  const { service, clock, models } = harness(term)
  service.tick()
  service.noteFeed()
  await write(term, 'make -j8\r\n')
  service.tick()
  service.propose({ command: 'ls -la', risk: 'read' })

  for (let i = 0; i < 120; i++) {                // one minute of a terminal that is not at a prompt
    await write(term, `  building object ${i}.o\r\n`)
    clock.advance(500)
    service.tick()
    assert.notEqual(service.gate().gate, 'clean', 'a busy terminal is never clean, however long it takes')
  }
  assert.ok(!models.some(m => m.state !== null),
    'elapsed time must never mount the bar or start the queued proposal for a terminal that is not at a prompt')
  assert.equal(service.state(), null)
})
