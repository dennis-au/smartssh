// Registers main-process error logging - must be first so it catches import-time errors
import { logMainError } from './errors'

import { app, ipcMain, Menu, dialog, nativeTheme } from 'electron'

// VC++ 2015-2022 x64 runtime preflight. Deliberately this early: the SSH engine is a native addon
// (russh.win32-x64-msvc.node) and on an image without the runtime its dlopen fails with Windows
// error 126, which used to leave the splash on screen forever with no message. Nothing below this
// line loads a native module, and no window is created until the probe has passed.
import { runRuntimePreflight, presentMissingRuntime } from './vcredistPreflight'
import { EXIT_CODE_MISSING_RUNTIME } from '../../smartssh/app/vcredist.mjs'

// set userData Path on portable version
import './portable'

const runtimePreflight = runRuntimePreflight()
if (runtimePreflight.applicable && !runtimePreflight.ok) {
    console.error('[smartssh] VC++ runtime preflight failed:')
    console.error(runtimePreflight.message)
}

// set defaults of environment variables
import 'dotenv/config'
process.env.TABBY_PLUGINS ??= ''
process.env.TABBY_CONFIG_DIRECTORY ??= app.getPath('userData')

process.setSourceMapsEnabled(true)
import './sentry'
import './lru'
import { parseArgs } from './cli'
import { Application } from './app'
import electronDebug from 'electron-debug'
import { loadConfig } from './config'

const argv = parseArgs(process.argv, process.cwd())

// eslint-disable-next-line @typescript-eslint/init-declarations
let configStore: any

try {
    configStore = loadConfig()
} catch (err) {
    dialog.showErrorBox('Could not read config', err.message)
    app.exit(1)
}

process.mainModule = module

const application = new Application(configStore)

// Register tabby:// URL scheme
if (process.defaultApp) {
    if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('tabby', process.execPath, [process.argv[1]])
    }
} else {
    app.setAsDefaultProtocolClient('tabby')
}

ipcMain.on('app:new-window', () => {
    application.newWindow()
})

process.on('uncaughtException', err => {
    application.broadcast('uncaughtException', err)
})

if (argv.d) {
    electronDebug({
        isEnabled: true,
        showDevTools: true,
        devToolsMode: 'undocked',
    })
}

app.on('activate', async () => {
    if (!application.hasWindows()) {
        application.newWindow()
    } else {
        application.focus()
    }
})

// Handle URL scheme on macOS
app.on('open-url', async (event, url) => {
    event.preventDefault()
    console.log('Received open-url event:', url)
    if (!application.hasWindows()) {
        process.argv.push(url)
    } else {
        await app.whenReady()
        application.handleSecondInstance([url], process.cwd())
    }
})

app.on('second-instance', async (_event, newArgv, cwd) => {
    application.handleSecondInstance(newArgv, cwd)
})

if (!app.requestSingleInstanceLock()) {
    app.quit()
    app.exit(0)
}

app.on('ready', async () => {
    // Windows UIA / accessibility tooling (winapp, uitree, pywinauto, winauto-mcp) only sees an
    // Electron renderer's accessibility tree when it is forced on: Chromium normally enables it
    // lazily when a screen reader announces itself, which automated clients never do, so the window
    // otherwise exposes a shell with no terminal, proposal bar or approve/reject buttons.
    // The main process owns this toggle (a renderer cannot), and Electron requires it after the
    // `ready` event — hence this position, before the first window exists. Electron's typings mark
    // the API `@platform darwin,win32`; on Linux it is absent/ inert without the
    // `--force-renderer-accessibility` switch, so it stays behind this guard rather than risking a
    // startup TypeError on Linux dev builds. Windows is the product target.
    if (process.platform === 'win32' || process.platform === 'darwin') {
        app.setAccessibilitySupportEnabled(true)
    }

    // SmartSSH's own look is dark (the design tokens in app/src/smartssh-theme.scss are the product
    // palette). Chromium maps `prefers-color-scheme` onto the OS/user setting, so on a light Windows
    // profile the app used to come up light with no way to say otherwise. Dark is therefore the
    // default, and only an explicit opt-in follows the OS — the light token block stays reachable
    // (and readable) without giving up the product's own default.
    const themeSource = String(process.env.SMARTSSH_THEME_SOURCE ?? 'dark').toLowerCase()
    nativeTheme.themeSource = themeSource === 'system' || themeSource === 'light' ? themeSource : 'dark'
    console.log('[smartssh] theme: ' + nativeTheme.themeSource + ' (dark=' + nativeTheme.shouldUseDarkColors + ')')

    // A missing VC++ runtime must end in one readable dialog, not a splash window that never
    // advances. presentMissingRuntime() only returns 'continue' after a re-probe found the runtime.
    if (runtimePreflight.applicable && !runtimePreflight.ok) {
        const outcome = await presentMissingRuntime(runtimePreflight)
        if (outcome !== 'continue') {
            console.error('[smartssh] exiting: Microsoft Visual C++ 2015–2022 x64 Redistributable missing')
            app.exit(EXIT_CODE_MISSING_RUNTIME)
            return
        }
        console.log('[smartssh] VC++ runtime found after the user fixed it - starting normally')
    }

    if (process.platform === 'darwin') {
        app.dock?.setMenu(Menu.buildFromTemplate([
            {
                label: 'New window',
                click () {
                    this.app.newWindow()
                },
            },
        ]))
    }

    try {
        application.init()

        const window = await application.newWindow({ hidden: argv.hidden })
        await window.ready
        window.passCliArguments(process.argv, process.cwd(), false)
        window.focus()
    } catch (err) {
        logMainError('Failed to open window', err)
        dialog.showErrorBox('Smart SSH failed to start', String(err?.stack ?? err))
        app.exit(1)
    }
})
