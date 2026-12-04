// contract: v62
// unhandled-rejection.test.mjs — the renderer may never leave a rejected promise unattended.
//
// R2 (VM 210, 2026-12-04): the renderer console printed `Uncaught (in promise): [object Undefined]`
// every few seconds with no user action. That text is Angular's zone reporting a promise nobody
// awaited, whose rejection value carried no message — the failure was invisible. The card's rule is
// explicit: find the source and catch it, never swallow the process's errors with a global handler.
//
// What this file proves:
//   1. every fire-and-forget task the relay stack owns (inbox poll, heartbeat, context push,
//      supervisor connect/beat) reports its failure through onEvent and never leaks a rejection;
//   2. the allowlist save reports a failing `config.save()` as an error the page shows — it does not
//      fire-and-forget the promise (that was also the R1 lost-save mechanism);
//   3. the shipped code contains no `process.on('unhandledRejection')` blanket handler, and every
//      `void <promise>` in the shipped relay wiring has a catch behind it.
//
// The detector is the test's own `process.on('unhandledRejection')` — a test may observe the process
// to prove the app does not; the app may not silence it.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import { createContextPusher } from '../app/contextPusher.mjs'
import { createHeartbeat } from '../app/heartbeat.mjs'
import { createRelaySupervisor } from '../app/relaySupervisor.mjs'
import { createRelayWork } from '../app/relayWork.mjs'
import { persistAllowlist } from '../app/allowlistStore.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const TARGET = { host: '192.168.0.196', port: 22, user: 'root' }
const TAB = { tabId: 'tab-r2', sessionId: 'sess-r2' }

/** Everything the app must have caught: a rejection that reached the process is a defect. */
const leaks = []
const collect = reason => leaks.push(describeRejection(reason))
process.on('unhandledRejection', collect)
after(() => {
    process.off('unhandledRejection', collect)
    for (const root of roots) rmSync(root, { recursive: true, force: true })
})
const roots = []

function describeRejection (reason) {
    if (reason instanceof Error) return `${reason.name}: ${reason.message}`
    return `non-error rejection: ${String(reason)} (${Object.prototype.toString.call(reason)})`
}

const settle = (ms = 60) => new Promise(resolvePromise => setTimeout(resolvePromise, ms))

/** A relay client where every call rejects the way a dead relay does. */
function deadClient (code = 'network') {
    const fail = () => Promise.reject(Object.assign(new Error('relay unreachable'), { code }))
    return {
        inbox: fail,
        pushContext: fail,
        rejectProposal: fail,
        registerTab: fail,
        heartbeat: fail,
    }
}

/* ------------------------------------------------------------------ 1. the relay stack */

test('a dead relay never leaves an unattended promise behind (poll / push / beat / reconnect)', async () => {
    leaks.length = 0
    const events = []
    const work = createRelayWork({
        client: deadClient(),
        service: { propose: () => {}, armed: () => true, noteOffline: () => {} },
        tabId: TAB.tabId,
        sessionId: TAB.sessionId,
        host: TARGET.host,
        registration: () => TARGET,
        target: () => TARGET,
        allowlist: () => '192.168.0.196:22:root',
        capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
        onProposal: () => ({ queued: true }),
        onEvent: event => events.push(event),
    })
    const beat = createHeartbeat({
        client: deadClient(),
        tabId: TAB.tabId,
        sessionId: TAB.sessionId,
        onEvent: event => events.push(event),
    })
    const pusher = createContextPusher({
        client: deadClient(),
        capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
        tabId: TAB.tabId,
        sessionId: TAB.sessionId,
        host: TARGET.host,
        throttleMs: 5,
        onEvent: event => events.push(event),
    })
    const supervisor = createRelaySupervisor({
        connect: () => Promise.reject(Object.assign(new Error('401'), { code: 'relay_token_invalid', status: 401 })),
        probe: () => Promise.reject(Object.assign(new Error('gone'), { code: 'not_found' })),
        beatMs: 20,
        backoff: [10, 10],
        cap: 10,
        onEvent: event => events.push(event),
    })
    try {
        // Every one of these starts work that used to be a bare `void promise`.
        work.start()
        beat.start()
        pusher.onData('x')
        supervisor.start()
        await work.poll()
        await beat.tick().catch(() => null)
        await pusher.flush()
        await settle(120)
    } finally {
        work.stop()
        beat.stop()
        pusher.stop()
        supervisor.stop()
    }
    await settle(40)

    assert.deepEqual(leaks, [], 'no unhandled rejection may escape the relay stack')
    assert.ok(events.some(event => event.type === 'error'), 'the failure was reported through onEvent')
    assert.ok(beat.failures > 0, 'the heartbeat counted its failures instead of throwing them away')
})

/* ------------------------------------------------------------------ 2. the allowlist save */

test('a failing config.save() is an error the page shows, not an unattended promise', async () => {
    leaks.length = 0
    const config = {
        store: { smartssh: { allowedTargets: '' } },
        async save () { throw new Error('disk full') },
        readRaw () { return 'smartssh:\n  allowedTargets: 192.168.0.196:22:root\n' },
    }
    // The shipped call site is `try { await persistAllowlist(...) } catch (error) { status = danger }`.
    // Reproduced here without its Angular shell: the rejection must arrive as a value the caller
    // handles (with a code the page can print), and nothing may be left unhandled.
    let shown = null
    try {
        await persistAllowlist({ config, text: '192.168.0.196:22:root' })
    } catch (error) {
        shown = { code: error.code, message: error.message }
    }
    await settle(40)
    assert.equal(shown?.code, 'save_failed', 'the page gets a code it can render')
    assert.match(shown?.message ?? '', /儲存失敗/)
    assert.deepEqual(leaks, [], 'the failed save left no unhandled rejection')
})

/* ------------------------------------------------------------------ 3. the shipped wiring */

function assertNoBlanketSwallow (source, label) {
    assert.doesNotMatch(source, /process\.on\(\s*['"]unhandledRejection['"]/,
        `${label} must not install a global unhandledRejection handler`)
    assert.doesNotMatch(source, /window\.addEventListener\(\s*['"]unhandledrejection['"]/,
        `${label} must not install a global unhandledrejection listener`)
}

test('every fire-and-forget in the shipped wiring carries a catch, and nothing swallows globally', () => {
    const base = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
    const settings = readRepo('tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts')
    const heartbeat = readRepo('smartssh/app/heartbeat.mjs')
    const relayWork = readRepo('smartssh/app/relayWork.mjs')
    const supervisor = readRepo('smartssh/app/relaySupervisor.mjs')

    for (const source of [base, settings, heartbeat, relayWork, supervisor]) {
        assertNoBlanketSwallow(source, 'the app')
    }
    // The standalone beat loop is the one task that starts itself on a timer: its rejection is
    // reported once through onEvent and then caught — never left to the zone.
    assert.match(heartbeat, /void tick\(\)\.catch\(\(\) => null\)/,
        'the heartbeat loop catches the tick it fires')
    assert.match(heartbeat, /const beat = tick\(\)\.catch\(\(\) => null\)/,
        'and so does every later beat')
    // The inbox poll is awaited by the interval, and its own body catches: no rejection escapes.
    assert.match(relayWork, /timer = setInterval\(poll, pollMs\)/)
    assert.match(relayWork, /void register\(\)/)
    assert.match(relayWork, /if \(!stopped\) routeFailure\('inbox', error\)/,
        'a failed poll becomes an event, not a rejection')
    // The supervisor promises the same: a failed connect/probe is a state transition.
    assert.match(supervisor, /void attempt\(\)/)
    assert.match(supervisor, /const run = beat\(\)\n\s*scheduleBeat\(\)\n\s*return run/,
        'the beat is returned to the timer, which has already caught it inside beat()')
    assert.match(supervisor, /emit\(\{ type: 'probe_failed'/, 'a failed beat is reported, not thrown')
})

/* ------------------------------------------------------------------ 4. mutant */

function mutatedTree () {
    const root = mkdtempSync(join(tmpdir(), 'smartssh-unhandled-'))
    cpSync(join(REPO_ROOT, 'smartssh/app'), join(root, 'app'), { recursive: true })
    cpSync(join(REPO_ROOT, 'smartssh/core'), join(root, 'core'), { recursive: true })
    roots.push(root)
    return root
}

test('mutant: removing the heartbeat catch leaves an unhandled rejection (R2 comes back)', async () => {
    const root = mutatedTree()
    const file = join(root, 'app/heartbeat.mjs')
    const original = readFileSync(file, 'utf8')
    const anchor = 'void tick().catch(() => null)'
    assert.ok(original.includes(anchor), 'mutant anchor not found')
    writeFileSync(file, original.replace(anchor, 'void tick()'))

    // Run in a child process: the leak is the whole point, and the test runner would otherwise
    // fail the file instead of letting us assert on it. The child installs its own detector and
    // prints what escaped.
    const probe = (moduleUrl) => {
        const script = `
            const leaks = []
            process.on('unhandledRejection', reason => leaks.push(String(reason && reason.message || reason)))
            const mod = await import(${JSON.stringify(moduleUrl)})
            const beat = mod.createHeartbeat({
                client: { heartbeat: () => Promise.reject(Object.assign(new Error('relay unreachable'), { code: 'network' })) },
                tabId: 'tab-r2', sessionId: 'sess-r2',
            })
            beat.start()
            await new Promise(resolvePromise => setTimeout(resolvePromise, 120))
            beat.stop()
            await new Promise(resolvePromise => setTimeout(resolvePromise, 60))
            console.log(JSON.stringify({ leaks, failures: beat.failures }))
        `
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
        return JSON.parse(result.stdout.trim().split('\n').pop())
    }

    const healthy = probe(pathToFileURL(join(REPO_ROOT, 'smartssh/app/heartbeat.mjs')).href)
    assert.equal(healthy.leaks.length, 0, 'the shipped heartbeat leaks nothing')
    assert.ok(healthy.failures > 0, 'and still reports its failures')

    const mutant = probe(pathToFileURL(file).href)
    assert.ok(mutant.leaks.length > 0,
        'a heartbeat that drops its catch must surface as an unhandled rejection — otherwise this test proves nothing')
    assert.ok(mutant.leaks.some(text => /relay unreachable/.test(text)),
        'and the leaked rejection carries the relay failure')
})

/* ------------------------------------------------------------------ 5. the optional tasks */

/*
 * `runTask()` is the app's answer to `void promise`: the task's failure is reported to its owner
 * (the caller passes one), and it cannot reach the process. The card's R2 message is the reason
 * this is a contract and not a style rule — `Uncaught (in promise): [object Undefined]` is what a
 * rejected-with-nothing promise looks like once nobody is listening.
 */
test('an optional task reports its failure and leaves no unhandled rejection (even when it rejects with undefined)', async () => {
    leaks.length = 0
    const reported = []
    const { runTask } = await import('../app/safeTask.mjs')

    const result = await runTask(Promise.reject(undefined), error => reported.push(error))
    assert.equal(result, null, 'a failed optional task resolves to null, never to a rejection')
    // The exact R2 shape: a rejection carrying no value at all.
    assert.deepEqual(reported, [undefined], 'the owner was told, with the value the promise rejected with')
    await settle(40)
    assert.deepEqual(leaks, [], 'no unhandled rejection may escape runTask')

    // A reporter that throws must not turn into an unhandled rejection either.
    leaks.length = 0
    await runTask(Promise.reject(new Error('x')), () => { throw new Error('bad reporter') })
    await settle(40)
    assert.deepEqual(leaks, [])
})

test('mutant: dropping runTask\'s catch brings the rejection back (R2)', async () => {
    const root = mutatedTree()
    const file = join(root, 'app/safeTask.mjs')
    // CRLF on a Windows checkout (core.autocrlf=true); the anchor is written with '\n'.
    const original = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    const anchor = [
        '  return Promise.resolve(promise).catch(error => {',
        '    report(onError, error)',
        '    return null',
        '  })',
    ].join('\n')
    assert.ok(original.includes(anchor), 'mutant anchor not found')
    writeFileSync(file, original.replace(anchor, '  return Promise.resolve(promise)'))

    const probe = moduleUrl => {
        const script = `
            const leaks = []
            process.on('unhandledRejection', reason => leaks.push(String(reason === undefined ? 'undefined' : reason)))
            const mod = await import(${JSON.stringify(moduleUrl)})
            mod.runTask(Promise.reject(undefined), () => {})
            await new Promise(resolvePromise => setTimeout(resolvePromise, 80))
            console.log(JSON.stringify({ leaks }))
        `
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
        return JSON.parse(result.stdout.trim().split('\n').pop())
    }

    const healthy = probe(pathToFileURL(join(REPO_ROOT, 'smartssh/app/safeTask.mjs')).href)
    assert.deepEqual(healthy.leaks, [], 'the shipped runTask leaks nothing')

    const mutant = probe(pathToFileURL(file).href)
    assert.ok(mutant.leaks.some(text => text === 'undefined'),
        'a runTask without its catch must surface the undefined rejection — that is R2 coming back')
})

/* ------------------------------------------------------------------ 6. the update check */

/** The three places the app starts an update check, and the rejection handler each one needs. */
function assertUpdateChecksAreCaught (sources) {
    const { appRoot, settingsTab, mainProcess } = sources
    assert.match(appRoot,
        /this\.updater\.check\(\)\.then\(available => \{[\s\S]{0,200}?\}, error => \{\s*this\.logger\.warn\('automatic update check failed'/,
        'the automatic check in appRoot hands its rejection to a handler')
    assert.match(settingsTab,
        /try \{[\s\S]{0,400}?await this\.updater\.check\(\)[\s\S]{0,200}?\} catch \(error\) \{/,
        'the 「Check for updates」 button catches a failed check')
    assert.match(settingsTab, /finally \{\s*this\.checkingForUpdate = false/,
        'and always leaves the spinner')
    assert.match(mainProcess,
        /autoUpdater\.checkForUpdates\(\)\.catch\(error => \{/,
        'the main process handles the check it starts (the 404 that filled main-process-errors.log)')
}

test('every update check is caught, and no layer swallows rejections globally', () => {
    const sources = {
        appRoot: readRepo('tabby-core/src/components/appRoot.component.ts'),
        settingsTab: readRepo('tabby-settings/src/components/settingsTab.component.ts'),
        mainProcess: readRepo('app/lib/window.ts'),
    }
    assertUpdateChecksAreCaught(sources)
    for (const [label, source] of Object.entries(sources)) {
        assertNoBlanketSwallow(source, `the ${label} change`)
    }
    // The allowlist refresh is an optional task: it goes through runTask, never `void`.
    const base = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
    assert.doesNotMatch(base, /void relay\.registerTab\(/,
        'the allowlist refresh does not leave its rejection to the zone (R2)')
    assert.match(base, /runTask\(relay\.registerTab\(\{/)
})

test('mutant: removing the update-check handler reddens the update contract', () => {
    const root = mutatedTree()
    const file = join(root, 'appRoot.component.ts')
    writeFileSync(file, readRepo('tabby-core/src/components/appRoot.component.ts').replace(
        /this\.updater\.check\(\)\.then\(available => \{([\s\S]*?)\}, error => \{\s*this\.logger\.warn\('automatic update check failed', error\)\s*\}\)/,
        'this.updater.check().then(available => {$1})',
    ))
    const sources = {
        appRoot: readFileSync(file, 'utf8'),
        settingsTab: readRepo('tabby-settings/src/components/settingsTab.component.ts'),
        mainProcess: readRepo('app/lib/window.ts'),
    }
    assert.throws(() => assertUpdateChecksAreCaught(sources),
        'a build whose automatic check has no rejection handler must be red')
})
