// smartssh/app/vcredistStartup.mjs — what happens between "the runtime is missing" and "the app
// starts (or refuses to)". Pure decision logic: no `electron`, no filesystem, no clock.
//
// Why this module exists: the dialog loop used to live inside app/lib/vcredistPreflight.ts, which
// imports `electron` at module scope. That made the two paths the acceptance card cares about —
// "DLL missing, the user retries and the re-probe succeeds" and "the user cancels, exit code 3" —
// impossible to assert off Windows, so nobody could prove the retry button actually retries and the
// quit button actually exits with 3. Here the loop takes `probe`, `showDialog`, `openExternal` and
// `runInstaller` as injected functions, so a test drives every branch in milliseconds.
//
// The wording is deliberately the same strings the Electron adapter feeds to
// `dialog.showMessageBoxSync` (and the same constants the acceptance checklist uses), so a test that
// asserts the dialog's text is asserting the text a user sees.

import {
    EXIT_CODE_MISSING_RUNTIME,
    REDIST_URL,
    RUNTIME_TITLE_EN,
    RUNTIME_TITLE_ZH,
} from './vcredist.mjs'

/** Product name that prefixes the dialog title and message (kept out of callers). */
export const PRODUCT_NAME = 'Smart SSH'

/** Button identities. The dialog shows labels; everything after the click speaks ids. */
export const BUTTON = Object.freeze({
    INSTALL: 'install',
    DOWNLOAD: 'download',
    RETRY: 'retry',
    QUIT: 'quit',
})

/**
 * Hard stop for a dialog that can never be satisfied (a probe that always fails, a user who keeps
 * pressing Retry). Without it the loop spins forever with no window and no log line; with it the
 * process ends the same way every other dead end does: exit code 3.
 */
export const MAX_DIALOG_ATTEMPTS = 12

const BUTTON_LABELS = Object.freeze({
    install: '安裝本機的 vc_redist.x64.exe（Install）',
    download: '開啟下載頁面（Open download page）',
    retry: '已安裝，重試（Retry）',
    quit: '結束（Quit）',
})

/**
 * The exact text/button/enablement of the runtime dialog.
 *
 * `detail` is the preflight's own message (runtimeMessage() in vcredist.mjs): it names every missing
 * DLL, every directory searched, the download URL and the docs page. `hasInstaller` adds the
 * offline branch — the app runs an installer *the user placed* next to the exe, never one it fetched.
 *
 * @param {{detail?: string, hasInstaller?: boolean, product?: string}} [input]
 */
export function dialogPlan (input = {}) {
    const product = input.product ?? PRODUCT_NAME
    const hasInstaller = input.hasInstaller === true

    const ids = []
    if (hasInstaller) ids.push(BUTTON.INSTALL)
    ids.push(BUTTON.DOWNLOAD, BUTTON.RETRY, BUTTON.QUIT)

    const indexOf = (id) => ids.indexOf(id)

    return {
        title: `${product} · ${RUNTIME_TITLE_ZH}`,
        message: `${product} 無法啟動：${RUNTIME_TITLE_ZH}\n${product} cannot start: ${RUNTIME_TITLE_EN}`,
        detail: typeof input.detail === 'string' ? input.detail : '',
        ids,
        buttons: ids.map((id) => BUTTON_LABELS[id]),
        // A user on a machine with no browser is not helped by the default pointing at a download.
        defaultId: hasInstaller ? indexOf(BUTTON.INSTALL) : indexOf(BUTTON.DOWNLOAD),
        cancelId: indexOf(BUTTON.QUIT),
    }
}

/**
 * Drive "missing runtime" to a decision.
 *
 * Returns `{action: 'continue'}` only when a re-probe found the runtime *after* the user acted;
 * every other outcome is `{action: 'exit', exitCode: EXIT_CODE_MISSING_RUNTIME}`. Starting anyway is
 * not an option: that reproduces the splash that never advances (Windows error 126 on
 * russh.win32-x64-msvc.node), which is the defect this whole path exists to remove.
 *
 * The returned object also carries what happened (`dialogs`, `probes`, `installerRuns`,
 * `openedUrls`) so a test — and a bug report — can prove which branch ran instead of inferring it.
 *
 * @param {{
 *   first: {ok?: boolean, message?: string, missing?: {dll: string}[], dirs?: string[], installerPath?: string|null},
 *   probe: () => any | Promise<any>,
 *   showDialog: (plan: ReturnType<typeof dialogPlan>) => number | string | Promise<number | string>,
 *   openExternal?: (url: string) => any | Promise<any>,
 *   runInstaller?: (path: string) => number | null | Promise<number | null>,
 *   log?: (line: string) => void,
 *   product?: string,
 *   maxAttempts?: number,
 * }} input
 */
export async function resolveMissingRuntime (input = {}) {
    if (typeof input.probe !== 'function') throw new TypeError('resolveMissingRuntime: probe() is required')
    if (typeof input.showDialog !== 'function') throw new TypeError('resolveMissingRuntime: showDialog(plan) is required')

    const probe = input.probe
    const showDialog = input.showDialog
    const openExternal = typeof input.openExternal === 'function' ? input.openExternal : async () => {}
    const runInstaller = typeof input.runInstaller === 'function' ? input.runInstaller : async () => null
    const log = typeof input.log === 'function' ? input.log : () => {}
    const product = input.product ?? PRODUCT_NAME
    const maxAttempts = Number.isInteger(input.maxAttempts) && input.maxAttempts > 0
        ? input.maxAttempts
        : MAX_DIALOG_ATTEMPTS

    const dialogs = []
    const probes = []
    const installerRuns = []
    const openedUrls = []
    let attempts = 0

    let current = normaliseCheck(input.first)

    const finish = (action, reason) => ({
        action,
        exitCode: action === 'continue' ? 0 : EXIT_CODE_MISSING_RUNTIME,
        reason,
        attempts,
        dialogs,
        probes,
        installerRuns,
        openedUrls,
    })

    const reProbe = async () => {
        const next = normaliseCheck(await probe())
        probes.push(snapshot(next))
        current = { ...next, installerPath: current.installerPath ?? null }
        return current
    }

    for (;;) {
        if (attempts >= maxAttempts) {
            log(`[smartssh] runtime still missing after ${attempts} dialog(s) — giving up (exit ${EXIT_CODE_MISSING_RUNTIME})`)
            return finish('exit', 'too-many-attempts')
        }

        const plan = dialogPlan({
            detail: current.message,
            hasInstaller: current.installerPath !== null,
            product,
        })

        let choice
        try {
            choice = await showDialog(plan)
        } catch (err) {
            // A preflight that crashes must still leave the reason in the log and exit 3, never fall
            // through to the splash-plus-silence it replaces.
            log(`[smartssh] could not show the runtime dialog: ${messageOf(err)}`)
            log(current.message)
            return finish('exit', 'dialog-failed')
        }

        attempts += 1
        const action = buttonIdOf(choice, plan)
        dialogs.push({ ...plan, choice: action })

        if (action === BUTTON.QUIT) {
            log(`[smartssh] the user closed the runtime dialog with "${BUTTON_LABELS.quit}" (exit ${EXIT_CODE_MISSING_RUNTIME})`)
            return finish('exit', 'user-quit')
        }

        if (action === BUTTON.INSTALL) {
            const path = current.installerPath
            const exitCode = await runInstaller(path)
            installerRuns.push({ path, exitCode: exitCode ?? null })
            log(`[smartssh] vc_redist installer exit code: ${exitCode}`)
            if ((await reProbe()).ok) return finish('continue', 'runtime-installed')
            continue
        }

        if (action === BUTTON.DOWNLOAD) {
            try {
                await openExternal(REDIST_URL)
                openedUrls.push(REDIST_URL)
            } catch (err) {
                log(`[smartssh] could not open the download page: ${messageOf(err)}`)
            }
            if ((await reProbe()).ok) return finish('continue', 'runtime-detected')
            // Keep the dialog (and its Retry) in front of the user instead of dropping to a dead splash.
            continue
        }

        if (action === BUTTON.RETRY) {
            if ((await reProbe()).ok) return finish('continue', 'runtime-detected')
            continue
        }

        // No button, or a window closed without one: never start, never re-ask in a loop.
        log('[smartssh] the runtime dialog was closed without a choice')
        return finish('exit', 'window-closed')
    }
}

/** A probe result reduced to what the decision needs (never undefined). */
function normaliseCheck (value) {
    const check = value && typeof value === 'object' ? value : {}
    const missing = Array.isArray(check.missing) ? check.missing : []
    return {
        ok: check.ok === true,
        message: typeof check.message === 'string' ? check.message : '',
        dirs: Array.isArray(check.dirs) ? check.dirs : [],
        missing,
        installerPath: typeof check.installerPath === 'string' && check.installerPath.length > 0
            ? check.installerPath
            : null,
    }
}

/** What a probe looked like, without the full message (kept small for logs and assertions). */
function snapshot (check) {
    return { ok: check.ok, missing: check.missing.map((m) => (m && m.dll) || String(m)) }
}

/**
 * Map whatever the dialog returned to a button id.
 * Electron's `showMessageBoxSync` returns a button index (or `cancelId` when the window is closed);
 * tests may return the id directly. Anything unrecognised means "no choice" — the caller exits.
 */
function buttonIdOf (choice, plan) {
    if (typeof choice === 'number' && Number.isInteger(choice)) {
        return plan.ids[choice] ?? ''
    }
    if (typeof choice === 'string' && plan.ids.includes(choice)) return choice
    return ''
}

function messageOf (err) {
    return err && err.message ? err.message : String(err)
}
