// contract: v59
/**
 * Regression t_be4c2c0d — v1.0.255 registered a tab with the relay and then never refreshed that
 * tab's context: `line_count` froze at the initial snapshot (34), `prompt` stayed null and
 * `text_state` stayed `none` while the operator ran commands in the tab.
 *
 * Root cause: the only caller of `POST /v1/context.push` lived inside the relay inbox poll, so a
 * push happened only when a `context_request` item happened to be waiting. Nothing pushed when the
 * terminal produced output — a tab nobody explicitly asked about was a tab whose context never
 * moved, and because the prompt is only learned from a push response, `prompt` could never leave
 * null either.
 *
 * This suite proves the fix at two levels, and each level has its own reverse mutant:
 *
 *   1. TRIGGER (`smartssh/app/contextPusher.mjs`): a terminal data event pushes the window, and the
 *      pushed `line_count` grows with the output that arrived. The bytes are produced by the real
 *      `createRelayClient`, so `line_count`, `range` and `prompt_sample` are asserted on the body
 *      that would leave the app.
 *   2. SHIPPED COMPONENT (`tabby-terminal/src/api/baseTerminalTab.component.ts`): the push is
 *      attached to `this.session.output$` — the same stream the terminal paints from — and not to
 *      the proposal service / bar model, which only publishes when a proposal exists.
 *
 * Mutants that must each turn this file RED (see `mutant:` cases below):
 *   (a) delete the `output$` subscription in `attachContextPush`;
 *   (b) subscribe the pusher to a bar-model stream instead of `output$` (the shape of this
 *       regression: "push when the bar updates").
 */
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { createRelayClient } from '../app/relayClient.mjs'
import { attachContextPush, createContextPusher } from '../app/contextPusher.mjs'

const REPO_ROOT = new URL('../../', import.meta.url)
const scrub = text => text.replace(/\r\n/g, '\n')
const readSrc = path => scrub(readFileSync(new URL(path, REPO_ROOT), 'utf8'))
const component = readSrc('tabby-terminal/src/api/baseTerminalTab.component.ts')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')

/* ------------------------------------------------------------------ fixtures */

/** The smallest observable the component contract needs: `subscribe(handler)`. */
function outputStream () {
  const handlers = []
  return {
    subscribe (handler) {
      handlers.push(handler)
      return { unsubscribe () { const at = handlers.indexOf(handler); if (at >= 0) handlers.splice(at, 1) } }
    },
    emit (value) { for (const handler of [...handlers]) handler(value) },
    get subscribers () { return handlers.length },
  }
}

/**
 * A stand-in for the live terminal buffer. `capture()` answers the same shape the component's
 * `smartSSHWindow()` answers: the newest lines still in the buffer, 1-based `fromLine`/`toLine`.
 */
function fakeTerminal ({ lines = 34, limit = 200 } = {}) {
  let buffer = Array.from({ length: lines }, (_, index) => `boot line ${index + 1}`)
  let base = 0
  return {
    get lineCount () { return buffer.length },
    write (count) {
      for (let index = 0; index < count; index++) buffer.push(`output ${buffer.length + 1}`)
      if (buffer.length > limit) {
        const dropped = buffer.length - limit
        base += dropped
        buffer = buffer.slice(-limit)
      }
    },
    capture () { return { lines: [...buffer], fromLine: base + 1, toLine: base + buffer.length } },
  }
}

/** Real relay client, fake network: every request body is kept for assertions. */
function recordingClient () {
  const requests = []
  const fetchImpl = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    requests.push({ url, method: init.method, body })
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ received: { line_count: body?.line_count ?? 0 }, prompt: null }),
    }
  }
  return { requests, client: createRelayClient({ baseUrl: 'http://127.0.0.1:8787', token: 'test-token', fetchImpl }) }
}

/** A deterministic timer so "throttled" can be asserted without sleeping. */
function manualTimers () {
  const timers = []
  return {
    setTimer: handler => { timers.push(handler); return timers.length },
    clearTimer: () => {},
    run () { const due = timers.splice(0, timers.length); for (const handler of due) handler() },
    get pending () { return timers.length },
  }
}

const drain = () => new Promise(resolve => setTimeout(resolve, 20))

function pusherFor ({ term, rec, timers, sample = () => null, throttleMs = 500 }) {
  return createContextPusher({
    client: rec.client,
    capture: () => term.capture(),
    tabId: () => 'tab-1',
    sessionId: () => 'session-1',
    host: () => 'orancm01',
    sample,
    throttleMs,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
}

/* ------------------------------------------------------------------- A1 / A2 */

test('a terminal data event pushes the window, and line_count grows by the 3 new lines', async () => {
  const term = fakeTerminal({ lines: 34 })
  const rec = recordingClient()
  const timers = manualTimers()
  const output$ = outputStream()
  const pusher = pusherFor({ term, rec, timers })
  const detach = attachContextPush({ output$, pusher })

  assert.equal(output$.subscribers, 1, 'the pusher must be subscribed to the terminal output stream')
  assert.equal(rec.requests.length, 0, 'nothing may be pushed before the terminal produces output')

  term.write(3)
  output$.emit('output-3-lines')
  timers.run()
  await drain()

  assert.equal(rec.requests.length, 1, 'one data event must produce one context.push')
  const request = rec.requests[0]
  assert.equal(request.url, 'http://127.0.0.1:8787/v1/context.push')
  assert.equal(request.method, 'POST')
  assert.equal(request.body.line_count, 37, 'the pushed window must be 3 lines longer than the 34-line snapshot')
  assert.equal(request.body.range.fromLine, 1)
  assert.equal(request.body.range.toLine, 37)
  assert.equal(request.body.range.toLine - request.body.range.fromLine + 1, request.body.line_count)
  assert.equal(request.body.tab_id, 'tab-1')
  assert.equal(request.body.session_id, 'session-1')

  detach()
  assert.equal(output$.subscribers, 0, 'detaching must release the terminal output subscription')
})

test('chunks that arrive inside one throttle window are coalesced into one push', async () => {
  const term = fakeTerminal({ lines: 34 })
  const rec = recordingClient()
  const timers = manualTimers()
  const output$ = outputStream()
  const pusher = pusherFor({ term, rec, timers })
  attachContextPush({ output$, pusher })

  term.write(1)
  output$.emit('a')
  term.write(2)
  output$.emit('b')
  assert.equal(timers.pending, 1, 'a second chunk inside the window must not schedule a second push')
  timers.run()
  await drain()

  assert.equal(rec.requests.length, 1)
  assert.equal(rec.requests[0].body.line_count, 37, 'the coalesced push carries every line that arrived')
})

test('the prompt sample travels with the push once the terminal has a fresh prompt line', async () => {
  const term = fakeTerminal({ lines: 34 })
  const rec = recordingClient()
  const timers = manualTimers()
  const output$ = outputStream()
  let sample = null
  const pusher = pusherFor({ term, rec, timers, sample: () => sample })
  attachContextPush({ output$, pusher })

  sample = '$'
  term.write(2)
  output$.emit('after-enter')
  timers.run()
  await drain()

  assert.equal(rec.requests.length, 1)
  assert.equal(rec.requests[0].body.prompt_sample, '$', 'a fresh prompt token must ride the next push')
})

/* -------------------------------------------------------- shipped component */

test('the component attaches the push to session.output$, not to the bar model', () => {
  assert.match(component, /from\s*'[^']*\/contextPusher\.mjs'/,
    'the component must import the context pusher')
  assert.equal([...component.matchAll(/\bcreateContextPusher\s*\(/g)].length, 1,
    'the component must create exactly one context pusher')

  const attach = /attachContextPush\s*\(\s*\{[^}]*\}[^)]*\)/s.exec(component)?.[0] ?? ''
  assert.ok(attach, 'the component must call attachContextPush()')
  assert.match(attach, /output\$\s*:\s*this\.session\.output\$/, 'the subscription source must be session.output$')
  assert.match(attach, /pusher\s*:\s*this\.smartsshContextPusher/, 'the subscription must feed the SmartSSH pusher')

  // The shape of this regression: everything hangs off a bar-model update that never comes.
  const proposalSubscribe = /smartsshProposalService\.subscribe\s*\(([\s\S]*?)\n        \}\)/m.exec(component)?.[1] ?? ''
  assert.ok(proposalSubscribe, 'the proposal subscription must still exist')
  assert.doesNotMatch(proposalSubscribe, /smartsshContextPusher|attachContextPush/,
    'the context push must not hang off the bar/proposal model: it publishes only when a proposal exists')

  const stop = /stopSmartSSHProposal\s*\(\)\s*:\s*void\s*\{([\s\S]{0,1600}?)\n    \}/.exec(component)?.[1] ?? ''
  assert.match(stop, /smartsshContextPusher\?\.stop\(\)/, 'stopping the tab must stop the context pusher')
})

/* ---------------------------------------------------------------- mutants */

function copyTrees () {
  const root = mkdtempSync(join(tmpdir(), 'smartssh-context-push-mutant-'))
  for (const dir of ['app', 'core']) {
    cpSync(new URL(`../${dir}/`, import.meta.url), join(root, dir), { recursive: true })
  }
  return root
}

let mutantCounter = 0
const freshImport = file => import(`${pathToFileURL(file).href}?mutant=${mutantCounter++}`)

async function pushWithMutatedAttach (mutate) {
  const root = copyTrees()
  const moduleFile = join(root, 'app', 'contextPusher.mjs')
  const original = scrub(readFileSync(moduleFile, 'utf8'))
  const mutated = mutate(original)
  assert.notEqual(mutated, original, 'the mutation must change the source')
  writeFileSync(moduleFile, mutated)

  const { attachContextPush: attachMutant, createContextPusher: createMutant } = await freshImport(moduleFile)
  const term = fakeTerminal({ lines: 34 })
  const rec = recordingClient()
  const timers = manualTimers()
  const output$ = outputStream()
  const pusher = createMutant({
    client: rec.client, capture: () => term.capture(), tabId: () => 'tab-1', sessionId: () => 'session-1',
    host: () => 'orancm01', sample: () => null, throttleMs: 500,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  })
  attachMutant({ output$, pusher })
  term.write(3)
  output$.emit('chunk')
  timers.run()
  await drain()
  return rec.requests
}

test('mutant (a): dropping the output$ subscription leaves the context frozen', async () => {
  const requests = await pushWithMutatedAttach(source => source.replace(
    'const subscription = output$.subscribe(data => pusher.onData(data))',
    'const subscription = null'))
  assert.equal(requests.length, 0, 'without the output subscription nothing may be pushed')
})

test('mutant (b): pushing on a bar-model update instead of output leaves the context frozen', async () => {
  const requests = await pushWithMutatedAttach(source => source.replace(
    'const subscription = output$.subscribe(data => pusher.onData(data))',
    'const barModel$ = globalThis.__smartsshBarModel\n  const subscription = barModel$ ? barModel$.subscribe(() => pusher.onData()) : null'))
  assert.equal(requests.length, 0, 'a bar-model-only trigger pushes nothing while no proposal exists')
})
