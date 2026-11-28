// smartssh/app/vcredistStartup.test.mjs — the two startup paths the acceptance card names, asserted
// exactly: "the DLLs are missing and the user retries successfully" and "the user cancels, exit 3".
//
// Why this file exists: before the loop was extracted into vcredistStartup.mjs it lived inside
// app/lib/vcredistPreflight.ts, which imports `electron`. Nothing could prove off Windows that the
// Retry button re-probes, that the download button opens the x64 URL, or that closing the dialog ends
// in exit code 3, so "we show a dialog" was the only claim anyone could make. Here the whole loop is
// driven with injected functions: a probe that answers from a queue, a dialog that returns the index
// the user would have clicked, and an installer that just records its arguments.
//
// The probe results are built by checkRuntime() from vcredist.mjs (the module the app ships), so the
// dialog's detail text asserted below is the text the real preflight produces, not a fixture.
//
// Run: node smartssh/app/vcredistStartup.test.mjs
import assert from 'node:assert/strict'

import {
    checkRuntime,
    EXIT_CODE_MISSING_RUNTIME,
    REDIST_INSTALLER_NAME,
    REDIST_URL,
    RUNTIME_DLLS,
    RUNTIME_TITLE_EN,
    RUNTIME_TITLE_ZH,
} from './vcredist.mjs'
import {
    BUTTON,
    dialogPlan,
    MAX_DIALOG_ATTEMPTS,
    PRODUCT_NAME,
    resolveMissingRuntime,
} from './vcredistStartup.mjs'

const r = []
const t = (name, fn) => {
    try { fn(); r.push(['PASS', name]) } catch (e) { r.push(['FAIL', name + ' :: ' + e.message]) }
}
const ta = async (name, fn) => {
    try { await fn(); r.push(['PASS', name]) } catch (e) { r.push(['FAIL', name + ' :: ' + e.message]) }
}

const APP_DIR = 'C:\\Apps\\SmartSSH'
const SYSTEM_ROOT = 'C:\\Windows'
const INSTALLER = `${APP_DIR}\\${REDIST_INSTALLER_NAME}`

/**
 * A real preflight verdict for "this machine has exactly `dlls` installed in the app folder".
 * `checkRuntime` decides, so a change to the probe rules shows up here instead of hiding behind a
 * hand-written fixture.
 */
function check ({ dlls = [], withInstaller = false } = {}) {
    const want = new Map(dlls.map((dll) => [`${APP_DIR}\\${dll}`.toLowerCase(), true]))
    if (withInstaller) want.set(INSTALLER.toLowerCase(), true)
    const result = checkRuntime({
        platform: 'win32',
        exeDir: APP_DIR,
        portableDir: APP_DIR,
        systemRoot: SYSTEM_ROOT,
        exists: (p) => want.has(p.toLowerCase()),
    })
    return { ...result, installerPath: withInstaller ? INSTALLER : null }
}

const MISSING = () => check({ dlls: [] })
const INSTALLED = () => check({ dlls: RUNTIME_DLLS })

/** probe() answering from a queue; the last answer repeats (so an always-missing probe is easy). */
function probeQueue (...results) {
    const calls = []
    return {
        calls,
        probe: () => {
            const next = results[Math.min(calls.length, results.length - 1)]
            calls.push(next)
            return next
        },
    }
}

/** showDialog() that records every plan and answers with the next scripted choice. */
function dialogQueue (...choices) {
    const plans = []
    return {
        plans,
        showDialog: (plan) => {
            plans.push(plan)
            const choice = choices[Math.min(plans.length - 1, choices.length - 1)]
            return choice
        },
    }
}

const indexOf = (plan, id) => plan.ids.indexOf(id)
const silent = () => {}

// --------------------------------------------------------------- 1. the dialog a user actually reads

t('dialog names the runtime in both languages and offers download / retry / quit', () => {
    const plan = dialogPlan({ detail: 'DETAIL' })
    assert.equal(plan.title, `${PRODUCT_NAME} · ${RUNTIME_TITLE_ZH}`)
    assert.equal(plan.message, `${PRODUCT_NAME} 無法啟動：${RUNTIME_TITLE_ZH}\n${PRODUCT_NAME} cannot start: ${RUNTIME_TITLE_EN}`)
    assert.equal(plan.detail, 'DETAIL')
    assert.deepEqual(plan.ids, [BUTTON.DOWNLOAD, BUTTON.RETRY, BUTTON.QUIT])
    assert.deepEqual(plan.buttons, [
        '開啟下載頁面（Open download page）',
        '已安裝，重試（Retry）',
        '結束（Quit）',
    ])
    assert.equal(plan.defaultId, 0, 'without an installer the default action is the download page')
    assert.equal(plan.cancelId, 2, 'closing the window is the quit button')
    assert.ok(!plan.buttons.some((b) => b.includes('vc_redist.x64.exe')), 'no install button without a local installer')
})

t('a user-supplied installer adds an install button and becomes the default', () => {
    const plan = dialogPlan({ detail: 'DETAIL', hasInstaller: true })
    assert.deepEqual(plan.ids, [BUTTON.INSTALL, BUTTON.DOWNLOAD, BUTTON.RETRY, BUTTON.QUIT])
    assert.ok(plan.buttons[0].includes(REDIST_INSTALLER_NAME), 'the install button names the file it runs')
    assert.equal(plan.defaultId, 0)
    assert.equal(plan.cancelId, 3)
})

// --------------------------------------------------------------- 2. PATH A: missing -> retry -> ok

await ta('DLL missing + user chooses Retry + re-probe finds them => continue, exit code 0', async () => {
    const missing = MISSING()
    const probes = probeQueue(INSTALLED())
    const dialogs = dialogQueue(1) // [download, retry, quit] -> 1 = retry

    const result = await resolveMissingRuntime({
        first: missing,
        probe: probes.probe,
        showDialog: dialogs.showDialog,
        log: silent,
    })

    assert.equal(result.action, 'continue', `expected continue, got ${result.action} (${result.reason})`)
    assert.equal(result.exitCode, 0, 'a successful start must not carry the missing-runtime exit code')
    assert.equal(result.reason, 'runtime-detected')
    assert.equal(result.attempts, 1, 'one dialog is enough when the user installed the runtime')
    assert.equal(probes.calls.length, 1, 'Retry must re-probe exactly once')
    assert.deepEqual(result.probes, [{ ok: true, missing: [] }], 'the successful re-probe is recorded')
    assert.equal(result.dialogs.length, 1)
    assert.equal(result.dialogs[0].choice, BUTTON.RETRY)
    assert.deepEqual(result.installerRuns, [], 'no installer may run when the user brought their own')
    assert.deepEqual(result.openedUrls, [], 'Retry must not open the download page')

    // The dialog the user saw, verbatim enough to be actionable.
    const shown = result.dialogs[0]
    assert.equal(shown.title, `${PRODUCT_NAME} · ${RUNTIME_TITLE_ZH}`)
    for (const needle of [RUNTIME_TITLE_ZH, RUNTIME_TITLE_EN, ...RUNTIME_DLLS, REDIST_URL]) {
        assert.ok(shown.detail.includes(needle), `dialog detail no longer contains: ${needle}`)
    }
    assert.ok(shown.buttons.includes('已安裝，重試（Retry）'), 'the retry button must be offered')
})

// --------------------------------------------------------------- 3. PATH B: cancel => exit code 3

await ta('user cancels (Quit) => exit, exit code 3, no re-probe and no installer', async () => {
    const missing = MISSING()
    const probes = probeQueue(INSTALLED()) // would succeed if it were ever called: it must not be
    const dialogs = dialogQueue(2) // [download, retry, quit] -> 2 = quit

    const result = await resolveMissingRuntime({
        first: missing,
        probe: probes.probe,
        showDialog: dialogs.showDialog,
        log: silent,
    })

    assert.equal(result.action, 'exit')
    assert.equal(result.exitCode, EXIT_CODE_MISSING_RUNTIME)
    assert.equal(result.exitCode, 3, 'the acceptance card pins exit code 3')
    assert.equal(result.reason, 'user-quit')
    assert.equal(result.attempts, 1)
    assert.equal(probes.calls.length, 0, 'quitting must not re-probe')
    assert.equal(dialogs.plans.length, 1)
    assert.equal(result.dialogs[0].choice, BUTTON.QUIT)
    assert.deepEqual(result.installerRuns, [])
    assert.deepEqual(result.openedUrls, [])
})

await ta('closing the dialog (no button, index -1) is also exit code 3', async () => {
    const dialogs = dialogQueue(-1)
    const result = await resolveMissingRuntime({
        first: MISSING(),
        probe: () => INSTALLED(),
        showDialog: dialogs.showDialog,
        log: silent,
    })
    assert.equal(result.action, 'exit')
    assert.equal(result.exitCode, 3)
    assert.equal(result.reason, 'window-closed')
})

await ta('a dialog that cannot be shown still exits 3 and leaves the reason in the log', async () => {
    const logged = []
    const missing = MISSING()
    const result = await resolveMissingRuntime({
        first: missing,
        probe: () => INSTALLED(),
        showDialog: () => { throw new Error('no display') },
        log: (line) => logged.push(line),
    })
    assert.equal(result.action, 'exit', 'an unavailable dialog must never let the app start')
    assert.equal(result.exitCode, 3)
    assert.equal(result.reason, 'dialog-failed')
    assert.ok(logged.some((l) => l.includes('no display')), `the dialog error was not logged: ${logged.join(' | ')}`)
    assert.ok(logged.some((l) => l.includes(RUNTIME_TITLE_ZH)), 'the runtime message itself must still be logged')
})

// --------------------------------------------------------------- 4. the other branches stay honest

await ta('Retry that still finds nothing asks again; a later Quit then exits 3', async () => {
    const probes = probeQueue(MISSING(), MISSING())
    const dialogs = dialogQueue(1, 2) // retry, quit
    const result = await resolveMissingRuntime({
        first: MISSING(),
        probe: probes.probe,
        showDialog: dialogs.showDialog,
        log: silent,
    })
    assert.equal(result.action, 'exit')
    assert.equal(result.exitCode, 3)
    assert.equal(result.dialogs.length, 2, 'a failed Retry must not silently drop the dialog')
    assert.deepEqual(result.dialogs.map((d) => d.choice), [BUTTON.RETRY, BUTTON.QUIT])
    assert.equal(probes.calls.length, 1)
})

await ta('download opens the official x64 URL and then re-probes', async () => {
    const opened = []
    const probes = probeQueue(INSTALLED())
    const dialogs = dialogQueue(0) // download
    const result = await resolveMissingRuntime({
        first: MISSING(),
        probe: probes.probe,
        showDialog: dialogs.showDialog,
        openExternal: async (url) => { opened.push(url) },
        log: silent,
    })
    assert.equal(result.action, 'continue')
    assert.deepEqual(opened, [REDIST_URL], 'the download button opens the Microsoft x64 URL exactly once')
    assert.deepEqual(result.openedUrls, [REDIST_URL])
    assert.deepEqual(result.installerRuns, [])
})

await ta('a drop-in installer is run with silent args, then re-probed', async () => {
    const runs = []
    const probes = probeQueue(INSTALLED())
    const first = check({ dlls: [], withInstaller: true })
    const dialogs = dialogQueue(0) // [install, download, retry, quit] -> 0 = install
    const result = await resolveMissingRuntime({
        first,
        probe: probes.probe,
        showDialog: dialogs.showDialog,
        runInstaller: async (path) => { runs.push(path); return 0 },
        log: silent,
    })
    assert.equal(result.action, 'continue')
    assert.equal(result.reason, 'runtime-installed')
    assert.deepEqual(runs, [INSTALLER], 'the app runs only the installer the user placed next to the exe')
    assert.deepEqual(result.installerRuns, [{ path: INSTALLER, exitCode: 0 }])
    assert.equal(result.dialogs[0].ids[0], BUTTON.INSTALL)
})

await ta('a probe that never succeeds cannot loop forever: bounded attempts, exit 3', async () => {
    const dialogs = dialogQueue(1) // always retry
    const result = await resolveMissingRuntime({
        first: MISSING(),
        probe: () => MISSING(),
        showDialog: dialogs.showDialog,
        log: silent,
        maxAttempts: 3,
    })
    assert.equal(result.action, 'exit')
    assert.equal(result.exitCode, 3)
    assert.equal(result.reason, 'too-many-attempts')
    assert.equal(result.dialogs.length, 3)
    assert.ok(MAX_DIALOG_ATTEMPTS >= 3, 'the production bound must be at least the test bound')
})

await ta('the loop refuses to run without a probe or a dialog', async () => {
    await assert.rejects(() => resolveMissingRuntime({ showDialog: () => 0 }), /probe\(\) is required/)
    await assert.rejects(() => resolveMissingRuntime({ probe: () => MISSING() }), /showDialog\(plan\) is required/)
})

// --------------------------------------------------------------- report

for (const [status, name] of r) console.log(`${status}  ${name}`)
const fails = r.filter(([status]) => status === 'FAIL').length
console.log(`${r.length - fails}/${r.length} passed`)
process.exit(fails ? 1 : 0)
