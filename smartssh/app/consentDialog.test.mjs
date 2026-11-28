// contract: v59
// consentDialog.test.mjs — the app-side half of the v3 consent gate.
//
// relayWork.test.mjs proves createRelayWork asks its `confirmText` port and counts only a literal
// `true`. What it cannot prove is what the *app* hands that port: the production wiring used to
// pass nothing at all (baseTerminalTab.component.ts had no `confirmText`), so every want_text
// request inside the shipped app walked the `no_ui` branch and contract v3's text path was dead.
// These cases drive the real module the component wires (smartssh/app/consentDialog.mjs) with the
// answers an Angular modal can actually produce, and assert the wire outcome of each.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createConfirmText } from './consentDialog.mjs'
import { createProposalService } from './proposalService.mjs'
import { consentPrompt, createRelayWork } from './relayWork.mjs'

const CANARY = 'CANARY-CONSENT-DIALOG-2f81'
const win = { lines: [`echo ${CANARY}`, 'echo hello'], fromLine: 1, toLine: 2 }
const textRequest = { kind: 'context_request', request_id: 'req-text', want_text: true }

function fixture ({ open, ...options } = {}) {
  const asks = []
  const pushOptions = []
  const pushes = []
  const events = []
  const boxes = [{ tab_id: 'tab-1', prompt: null, items: [textRequest] }]
  const service = createProposalService({ buffer: {}, schedule: false, metrics: false })
  const client = {
    async inbox () { return boxes[0] },
    async pushContext (input, opts) { pushes.push(input); pushOptions.push(opts); return { retained: { text: false } } },
  }
  const confirmText = createConfirmText({
    open: open === undefined ? undefined : async request => { asks.push(request); return open(request) },
  })
  const work = createRelayWork({
    client, service, tabId: 'tab-1', sessionId: 's-1', host: 'h.test',
    capture: () => win, clock: () => 1, confirmText, onEvent: event => events.push(event),
    ...options,
  })
  return { work, asks, pushes, pushOptions, events }
}

const ofType = (events, type) => events.filter(event => event.type === type)

test('the dialog answering the allow button pushes retain_text:true for that request', async () => {
  const { work, asks, pushOptions, events } = fixture({ open: async () => true })
  await work.poll()
  assert.equal(asks.length, 1, 'the person is asked exactly once per request')
  assert.deepEqual(pushOptions, [{ retain_text: true, request_id: 'req-text' }])
  assert.deepEqual(ofType(events, 'consent'), [
    { type: 'consent', requestId: 'req-text', decision: 'allowed', reason: 'allowed' },
  ])
})

test('a 拒絕 click (open resolves false) pushes counters only with declined:true', async () => {
  const { work, pushOptions, events } = fixture({ open: async () => false })
  await work.poll()
  assert.deepEqual(pushOptions, [{ retain_text: false, request_id: 'req-text', declined: true }])
  assert.deepEqual(ofType(events, 'consent'), [
    { type: 'consent', requestId: 'req-text', decision: 'declined', reason: 'declined' },
  ])
})

test('a dismissed dialog (the modal result rejecting) is a decline, not an error path', async () => {
  const { work, pushes, pushOptions, events } = fixture({
    open: async () => { throw new Error('dismissed: ESC') },
  })
  await work.poll()
  assert.deepEqual(pushOptions, [{ retain_text: false, request_id: 'req-text', declined: true }],
    'Esc / the close box must still push the counters window and never retain text')
  assert.equal(pushes.length, 1)
  assert.equal(pushes[0].lines, win.lines, 'the v2 counters window is unchanged')
  assert.deepEqual(ofType(events, 'consent').map(event => event.decision), ['declined'])
})

test('no dialog available is a decline: a missing opener never becomes consent', async () => {
  // Headless app, a terminal with no NgbModal provider, a window that never mounted: the port
  // exists but has nothing to open, which is exactly the state that shipped as silent decline.
  const { work, pushes, pushOptions, events } = fixture({ open: undefined })
  await work.poll()
  assert.deepEqual(pushOptions, [{ retain_text: false, request_id: 'req-text', declined: true }])
  assert.equal(pushes.length, 1)
  assert.equal(JSON.stringify(events).includes('allowed'), false)
})

test('only the literal true allows: every other answer a dialog can give is a decline', async () => {
  for (const answer of ['allow', 'true', 'yes', 1, {}, [], undefined, null]) {
    const { work, pushOptions } = fixture({ open: async () => answer })
    await work.poll()
    assert.deepEqual(pushOptions, [{ retain_text: false, request_id: 'req-text', declined: true }],
      `dialog answer ${JSON.stringify(answer)} must not be consent`)
  }
})

test('the port asked with the frozen consent copy and no terminal text', async () => {
  const { work, asks } = fixture({ open: async () => true })
  await work.poll()
  const prompt = asks[0]?.prompt
  assert.equal(asks[0]?.request_id, 'req-text')
  assert.equal(prompt?.title, consentPrompt().title)
  assert.equal(prompt?.allow, consentPrompt().allow)
  assert.equal(prompt?.decline, consentPrompt().decline)
  assert.equal(prompt?.body, consentPrompt({ lines: win.lines.length }).body)
  assert.equal(JSON.stringify(asks).includes(CANARY), false,
    'the dialog is asked for consent, it is never handed the window it is asking about')
})
