// contract: v59
// relayTextCanary.test.mjs — the one invariant that no other test can state in general:
// terminal text must not reach a log, an audit event, or an error message.
//
// Per-field tests pass for the wrong reason when a future field is added, so this case drives the
// whole app-side consent flow with a canary window and searches every surface that can outlive the
// process: console output, emitted events, error messages and stack traces. The wire body is
// asserted separately — it is the one place the window is *meant* to travel, and requiring the
// canary there proves the fixture was real (an empty window would make every check vacuous).
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createProposalService } from './proposalService.mjs'
import { createRelayClient, RelayError } from './relayClient.mjs'
import { createRelayWork } from './relayWork.mjs'

const CANARY = 'CANARY-TERMINAL-TEXT-7f3a91'
const LINES = [`echo ${CANARY}`, 'echo hello']
const win = { lines: LINES, fromLine: 1, toLine: 2 }

function captureConsole () {
  const lines = []
  const originals = {}
  for (const fn of ['log', 'error', 'warn', 'info', 'debug']) {
    originals[fn] = console[fn]
    console[fn] = (...args) => lines.push(args.map(String).join(' '))
  }
  return { lines, restore: () => Object.assign(console, originals) }
}

test('terminal text never reaches console output, audit events or error messages', async () => {
  const audit = captureConsole()
  const events = []
  const wireBodies = []
  const boxes = []
  let pushes = 0

  const client = {
    async inbox () { return boxes.shift() ?? { tab_id: 'tab-1', prompt: null, items: [] } },
    async pushContext (input, options) {
      pushes++
      wireBodies.push(JSON.stringify({ input, options }))
      // Fail in three different ways: refused allowance, plain bad request, allowed read.
      if (options?.retain_text === true) throw new RelayError('context_text_declined', { status: 409 })
      if (options === undefined) throw new RelayError('bad_request', { status: 400 })
      return { retained: { text: false, reason: 'declined' } }
    },
  }
  const service = createProposalService({ buffer: {}, schedule: false, metrics: false })
  const work = (options = {}) => createRelayWork({
    client, service, tabId: 'tab-1', sessionId: 's-1', host: 'h.test',
    capture: () => win, clock: () => 1, onEvent: event => events.push(event), ...options,
  })
  const request = (requestId, wantText) => ({ items: [{ kind: 'context_request', request_id: requestId, ...(wantText ? { want_text: true } : {}) }] })

  const consenting = work({ confirmText: async () => true })
  boxes.push(request('r-allow', true))
  await consenting.poll()
  consenting.stop()

  const declining = work({ confirmText: async () => false })
  boxes.push(request('r-decline', true))
  await declining.poll()
  declining.stop()

  const headless = work()
  boxes.push(request('r-noui', true))
  await headless.poll()
  headless.stop()

  const plain = work()
  boxes.push(request('r-plain', false))
  await plain.poll()
  plain.stop()

  // A transport failure must not quote the body it was trying to send either.
  const clientErrors = []
  const throwing = createRelayClient({
    baseUrl: 'http://127.0.0.1:9',
    token: 'x',
    now: () => 1,
    fetchImpl: async () => { throw Object.assign(new Error(`boom ${CANARY}`), { name: 'TypeError' }) },
  })
  try {
    await throwing.pushContext({
      session_id: 's-1', trigger: 'hermes_request', tab_id: 'tab-1', host: 'h.test',
      lines: LINES, range: { fromLine: 1, toLine: 2 },
    }, { retain_text: true, request_id: 'r-allow' })
  } catch (error) {
    clientErrors.push(String(error.message), String(error.stack))
  }

  audit.restore()

  assert.equal(events.length >= 4, true, 'the flow must have actually run')
  assert.equal(wireBodies.length, 4)
  for (const [label, haystack] of Object.entries({
    console: audit.lines.join('\n'),
    events: JSON.stringify(events),
    errors: clientErrors.join('\n'),
  })) {
    assert.equal(haystack.includes(CANARY), false, `${label} must never carry terminal text`)
  }
  // Not vacuous: the same canary did travel on the wire, so the searches above had something to miss.
  assert.equal(wireBodies.join('\n').includes(CANARY), true,
    'the canary must be in the pushed body, or this test proves nothing')
})
