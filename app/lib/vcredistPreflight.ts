// VC++ 2015-2022 x64 runtime preflight for the Electron main process.
//
// The failing path this replaces, measured on a clean Windows 11 24H2 image:
//   smartssh-1.0.242-portable-x64.exe  ->  splash drawn  ->  russh.win32-x64-msvc.node dlopen fails
//   (Windows error 126)  ->  renderer throws NullInjectorError: No provider for HostAppService
//   ->  no main window, ever, and nothing on screen said why.
//
// This file is a *translation layer* and nothing else. The decision (which DLLs, what the dialog says,
// what each button does, when to give up) lives in smartssh/app/vcredistStartup.mjs, which has no
// `electron` import and is therefore asserted off-Windows by vcredistStartup.test.mjs. Everything that
// genuinely needs a real machine — the filesystem probe, the native dialog, spawning the installer the
// user supplied — is injected here. Keeping the loop out of this file is what makes "the Retry button
// re-probes" and "Quit exits 3" provable instead of merely asserted in prose.
//
// It runs before any window exists, so a missing runtime can never present as a splash that never
// advances again.

import { app, dialog, shell } from 'electron'
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import {
    checkRuntime,
    findRedistInstaller,
    isWindowsPlatform,
    type RuntimeCheck,
} from '../../smartssh/app/vcredist.mjs'
import {
    resolveMissingRuntime,
    type DialogPlan,
    type StartupOutcome,
} from '../../smartssh/app/vcredistStartup.mjs'

/**
 * Acceptance-only seam: force the "runtime missing" verdict so the dialog path can be proven on a
 * machine that *has* the runtime, without renaming anything in System32. It can only make the app
 * refuse to start, never let it through, so it cannot be used to fake a pass.
 */
const SIMULATE_ENV = 'SMARTSSH_SIMULATE_MISSING_VCRUNTIME'

export interface RuntimePreflight extends RuntimeCheck {
    installerPath: string | null
}

function probe (): RuntimeCheck {
    const target = {
        platform: process.platform,
        systemRoot: process.env.SystemRoot ?? process.env.windir ?? undefined,
        // The folder the running image was extracted to (portable target: a temp dir).
        exeDir: path.dirname(app.getPath('exe')),
        // The folder the user actually sees and can drop a DLL / installer into.
        portableDir: process.env.PORTABLE_EXECUTABLE_DIR ?? undefined,
    }

    if (process.env[SIMULATE_ENV] === '1') {
        const forced = checkRuntime({ ...target, platform: 'win32', exists: () => false })
        return {
            ...forced,
            message: `(simulated / 模擬: ${SIMULATE_ENV}=1 — no DLL was actually removed)\n${forced.message}`,
        }
    }

    return checkRuntime({ ...target, exists: (p: string) => fs.existsSync(p) })
}

/**
 * Probe once and look for a drop-in installer. Used both for the start-up verdict and, by the shared
 * loop, for every re-probe — so a user who drops `vc_redist.x64.exe` next to the exe while the dialog
 * is open gets the Install button on the next round instead of having to restart the app.
 *
 * Never throws: a preflight that itself crashes the app would be the same bug with a new stack.
 */
export function runRuntimePreflight (): RuntimePreflight {
    try {
        const result = probe()
        const installer = result.applicable && !result.ok
            ? findRedistInstaller({ dirs: result.dirs, exists: (p: string) => fs.existsSync(p) })
            : null
        return { ...result, installerPath: installer?.path ?? null }
    } catch (err) {
        // Unknown state: let the app try (the old behaviour) rather than block a working machine.
        console.error('[smartssh] runtime preflight failed to run:', err)
        return {
            applicable: false,
            ok: true,
            platform: process.platform,
            dirs: [],
            found: [],
            missing: [],
            message: '',
            installerPath: null,
        }
    }
}

/** Run the user-supplied installer and resolve when it exits. Elevation is the installer's job (UAC). */
function runInstaller (installerPath: string): Promise<number | null> {
    return new Promise((resolvePromise) => {
        try {
            const child = spawn(installerPath, ['/install', '/passive', '/norestart'], {
                detached: false,
                stdio: 'ignore',
                windowsHide: false,
            })
            child.on('close', (code) => resolvePromise(code))
            child.on('error', (err) => {
                console.error('[smartssh] redist installer failed to start:', err)
                resolvePromise(null)
            })
        } catch (err) {
            console.error('[smartssh] redist installer threw:', err)
            resolvePromise(null)
        }
    })
}

/**
 * The native half of the dialog. The plan (title, message, detail, button labels and their order,
 * default and cancel ids) is built by the tested module; this only hands it to Electron.
 */
function showRuntimeDialog (plan: DialogPlan): number {
    return dialog.showMessageBoxSync({
        type: 'error',
        title: plan.title,
        message: plan.message,
        detail: plan.detail,
        buttons: plan.buttons,
        defaultId: plan.defaultId,
        cancelId: plan.cancelId,
        noLink: true,
    })
}

/**
 * Show the readable error and let the user fix it without leaving the app.
 *
 * Returns 'continue' only when a re-probe found the runtime (the caller then starts normally);
 * otherwise the process exits with EXIT_CODE_MISSING_RUNTIME, because starting would reproduce
 * exactly the silent splash this dialog replaces.
 */
export async function presentMissingRuntime (first: RuntimePreflight): Promise<'continue' | 'exit'> {
    const outcome: StartupOutcome = await resolveMissingRuntime({
        first,
        probe: runRuntimePreflight,
        showDialog: showRuntimeDialog,
        openExternal: (url: string) => shell.openExternal(url),
        runInstaller: (installerPath: string | null) => (
            installerPath === null ? Promise.resolve(null) : runInstaller(installerPath)
        ),
        log: (line: string) => console.log(line),
    })

    if (outcome.action === 'continue') return 'continue'

    console.error(
        `[smartssh] refusing to start without the VC++ 2015-2022 x64 runtime ` +
        `(exit ${outcome.exitCode}, reason=${outcome.reason}, dialogs=${outcome.attempts})`,
    )
    return 'exit'
}

export function isApplicable (result: RuntimePreflight): boolean {
    return result.applicable && isWindowsPlatform(result.platform)
}
