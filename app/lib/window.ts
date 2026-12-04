import * as glasstron from 'glasstron'
import { autoUpdater } from 'electron-updater'
import { Subject, Observable, debounceTime } from 'rxjs'
import { BrowserWindow, app, ipcMain, Rectangle, Menu, screen, BrowserWindowConstructorOptions, TouchBar, nativeImage, WebContents, nativeTheme } from 'electron'
import ElectronConfig = require('electron-config')
import { enable as enableRemote } from '@electron/remote/main'
import * as path from 'path'
import macOSRelease from 'macos-release'
import { compare as compareVersions } from 'compare-versions'
import { appendFileSync } from 'node:fs'
import { measurementPlan, measurementWindow, sweepWindowCases, measureAtStop, readContentSize } from '../../smartssh/app/measureWindow.mjs'
import { WM_NCLBUTTONDBLCLK, takeDblclick } from '../../smartssh/core/titlebarDblclick.mjs'
import { CAPTION_FALLBACK_DELAY_MS, captionFallbackAction, createCaptionArmer, shouldArmCaptionHook } from '../../smartssh/core/titlebarCaption.mjs'
import { isMeasureEnabled } from '../../smartssh/app/metricsPath.mjs'
import { sweepLogPath, formatEvent, formatStop } from '../../smartssh/app/measureSweepLog.mjs'

import type { Application } from './app'
import { parseArgs } from './cli'
import { parseTabbyURL, isTabbyURL } from './urlHandler'
import { isWindowsBuild } from './windows'


export interface WindowOptions {
    hidden?: boolean
}

type GlasstronWindow = BrowserWindow & {
    blurType?: string | null
    setBlur?: (_: boolean) => void
}

const isWindows11 = isWindowsBuild(22621)

const macOSVibrancyType: any = process.platform === 'darwin' ? compareVersions(macOSRelease().version || '0.0', '10.14', '>=') ? 'fullscreen-ui' : 'dark' : null

const activityIcon = nativeImage.createFromPath(`${app.getAppPath()}/assets/activity.png`)

/**
 * SMARTSSH_MEASURE=1: how long each measurement stop waits after the resize is confirmed (xterm
 * relayout) and how long it stays there, so the renderer's 120ms capture tick records the real
 * viewport for that geometry before the window moves on.
 */
const MEASURE_SETTLE_MS = 350
const MEASURE_DWELL_MS = 900
/**
 * SMARTSSH_MEASURE=1, sweep stops (t_b10bd9b5): a stop is *confirmed*, never sampled. The main
 * process asks the renderer what viewport it has right now and re-asks until the answer is the
 * geometry the window was put at, because a freshly resized window can report no terminal layout
 * for a few frames — and one blind 120ms tick used to cost a case for a whole run.
 */
const MEASURE_STOP_ATTEMPTS = 12
const MEASURE_STOP_RETRY_MS = 100
/** How long one stop read may wait for the renderer's answer before it counts as a failed attempt. */
const MEASURE_STOP_REPLY_TIMEOUT_MS = 1000
/** A tab that has not laid out yet can miss every stop in the first pass. */
const MEASURE_SWEEP_ATTEMPTS = 3
const MEASURE_SWEEP_RETRY_MS = 800

function appendSweepLog (format: () => string): void {
    try {
        if (isMeasureEnabled(process.env)) {
            appendFileSync(sweepLogPath(app.getPath('userData')), format() + '\n', 'utf8')
        }
    } catch (error) {
        console.warn('SmartSSH measurement sweep log write failed', error)
    }
}

function logSweepEvent (kind: string, fields: Record<string, string | number | boolean> = {}): void {
    appendSweepLog(() => formatEvent(kind, { ts: new Date().toISOString(), ...fields }))
}

function measureSizeLabel (size: { wCss: number, hCss: number } | null): string {
    return size ? `${size.wCss}x${size.hCss}` : 'unknown'
}

export class Window {
    ready: Promise<void>
    isMainWindow = false
    webContents: WebContents
    private visible = new Subject<boolean>()
    private closed = new Subject<void>()
    private window?: GlasstronWindow
    private windowConfig: ElectronConfig
    private windowBounds?: Rectangle
    private closing = false
    private lastVibrancy: { enabled: boolean, type?: string } | null = null
    private disableVibrancyWhileDragging = false
    private touchBarControl: any
    private isFluentVibrancy = false
    private dockHidden = false
    /** True while the SMARTSSH_MEASURE sweep is moving the window through the case geometries. */
    private measureSweepActive = false
    /** One sweep per window: the geometry evidence only has to be collected once. */
    private measureSweepDone = false
    /** Stop reads waiting for the renderer's `smartssh-measure-reading` answer, by request id. */
    private measureReadReplies = new Map<string, (reply: any) => void>()
    private measureReadSeq = 0
    /** One caption-double-click hook per window: a second handler would toggle twice. */
    private captionArmer = createCaptionArmer()
    private lastCaptionDblclickAt = -Infinity
    /** The options the window was created with — the armer re-reads them on every show. */
    private windowOptions: BrowserWindowConstructorOptions = {}
    /**
     * Install the caption-double-click fallback, at most once per window.
     *
     * Called at construction and again from `ready-to-show`/`show`: Electron can recreate the HWND
     * before the first show, and a hook installed on the previous window would never fire. The armer
     * keeps the second call from installing a second handler (two handlers would toggle twice).
     */
    armCaptionHook = (): void => {
        if (!this.window || this.window.isDestroyed()) {
            return
        }
        const options = this.windowOptions
        if (!shouldArmCaptionHook({ platform: process.platform, frame: options.frame, maximizable: options.maximizable })) {
            return
        }
        try {
            const { installed } = this.captionArmer.arm(() => {
                this.window!.hookWindowMessage(WM_NCLBUTTONDBLCLK, () => {
                    const gate = takeDblclick({ now: Date.now(), lastAt: this.lastCaptionDblclickAt })
                    if (!gate.take) {
                        return
                    }
                    this.lastCaptionDblclickAt = gate.lastAt
                    const beforeMaximized = this.window!.isMaximized()
                    // Let the message finish first: Chromium answers a drag-region double click on its
                    // own, and acting here as well is what cancelled the native toggle in v1.0.256.
                    setTimeout(() => this.applyCaptionFallback(beforeMaximized), CAPTION_FALLBACK_DELAY_MS)
                })
            })
            if (installed) {
                console.info('[smartssh] title bar: caption double click fallback armed')
            }
        } catch (error) {
            // Not fatal: the renderer still binds dblclick on the strips that are not drag regions,
            // and the next `show` retries the install.
            console.warn('SmartSSH title bar: WM_NCLBUTTONDBLCLK hook unavailable', error)
        }
    }

    get visible$ (): Observable<boolean> { return this.visible }
    get closed$ (): Observable<void> { return this.closed }

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
    constructor (private application: Application, private configStore: any, _options?: WindowOptions) {
        const options = _options ?? {}

        this.windowConfig = new ElectronConfig({ name: 'window' })
        this.windowBounds = this.windowConfig.get('windowBoundaries')

        const measuring = measurementWindow(process.env)
        const maximized = (measuring && measuring.width && measuring.height) ? false : this.windowConfig.get('maximized')
        const bwOptions: BrowserWindowConstructorOptions = {
            width: 800,
            height: 600,
            title: 'Smart SSH',
            minWidth: 400,
            minHeight: 300,
            webPreferences: {
                nodeIntegration: true,
                preload: path.join(__dirname, 'sentry.js'),
                backgroundThrottling: false,
                contextIsolation: false,
            },
            maximizable: true,
            frame: false,
            show: false,
            backgroundColor: '#00000000',
            acceptFirstMouse: true,
        }

        if (this.windowBounds) {
            Object.assign(bwOptions, this.windowBounds)
            const closestDisplay = screen.getDisplayNearestPoint( { x: this.windowBounds.x, y: this.windowBounds.y } )

            const [left1, top1, right1, bottom1] = [this.windowBounds.x, this.windowBounds.y, this.windowBounds.x + this.windowBounds.width, this.windowBounds.y + this.windowBounds.height]
            const [left2, top2, right2, bottom2] = [closestDisplay.bounds.x, closestDisplay.bounds.y, closestDisplay.bounds.x + closestDisplay.bounds.width, closestDisplay.bounds.y + closestDisplay.bounds.height]

            if ((left2 > right1 || right2 < left1 || top2 > bottom1 || bottom2 < top1) && !maximized) {
                bwOptions.x = closestDisplay.bounds.width / 2 - bwOptions.width! / 2
                bwOptions.y = closestDisplay.bounds.height / 2 - bwOptions.height! / 2
            }
        }

        if (measuring && typeof measuring.width === 'number' && typeof measuring.height === 'number') {
            bwOptions.width = measuring.width
            bwOptions.height = measuring.height
            bwOptions.useContentSize = true
            bwOptions.maximizable = false
            // Say it out loud: in measurement mode maximise really is disabled, so a title-bar double
            // click cannot resize the window. A B5 check run with SMARTSSH_MEASURE=1 sees the window
            // stay at 699x520 because of this flag, not because the title bar is broken.
            console.warn(`SmartSSH measurement: maximise disabled so the ${measuring.width}x${measuring.height} case geometry stays fixed`)
        }
        if (measuring?.note) {
            console.warn('SmartSSH measurement: ' + measuring.note)
        }

        if (this.configStore.appearance?.frame === 'native') {
            bwOptions.frame = true
        } else {
            // Frameless, with SmartSSH's own 32px title bar drawn by the renderer. The Windows
            // titleBarOverlay is deliberately NOT set: the overlay draws native caption buttons, and
            // the design puts our own minimise/maximise/close in the title bar — two sets of buttons
            // in one strip is not a style choice, it is a bug.
            bwOptions.titleBarStyle = 'hidden'
        }

        if (process.platform === 'darwin') {
            bwOptions.visualEffectState = 'active'
        }

        if (process.platform === 'darwin' || isWindows11) {
            this.window = new BrowserWindow(bwOptions) as GlasstronWindow
        } else {
            this.window = new glasstron.BrowserWindow(bwOptions) as GlasstronWindow
        }

        this.webContents = this.window.webContents

        // B5 (t_9dfdf86f): a `-webkit-app-region: drag` strip is answered by Chromium itself — a real
        // double click there maximises the window and never delivers WM_NCLBUTTONDBLCLK — but only
        // while the window is maximisable. This hook is therefore a *fallback* for a caption double
        // click nothing else answered: it records the state the message arrived in and only acts if
        // that state did not change. Toggling from inside the callback (what v1.0.256 shipped)
        // maximised and then let Chromium restore, so the two cancelled out and the window never moved.
        this.windowOptions = bwOptions
        this.armCaptionHook()
        // An HWND can be rebuilt between construction and the first show; arming is idempotent, so
        // re-arming on both events cannot install a second handler (which would toggle twice).
        this.window.on('ready-to-show', this.armCaptionHook)
        this.window.on('show', this.armCaptionHook)

        this.window.webContents.once('did-finish-load', () => {
            this.applyMica()
            if (process.platform === 'darwin') {
                this.window!.setVibrancy(macOSVibrancyType)
            } else if (process.platform === 'win32' && this.configStore.appearance?.vibrancy) {
                this.setVibrancy(true)
            }

            this.setDarkMode(this.configStore.appearance?.colorSchemeMode ?? 'dark')

            if (!options.hidden) {
                if (maximized) {
                    this.window!.maximize()
                } else {
                    this.window!.show()
                }
                this.window!.focus()
                this.window!.moveTop()
                application.focus()
            }
        })

        this.window.on('blur', () => {
            if (
                (this.configStore.appearance?.dock ?? 'off') !== 'off' &&
                this.configStore.appearance?.dockHideOnBlur &&
                !BrowserWindow.getFocusedWindow() &&
                this.window?.isEnabled()
            ) {
                this.hide()
            }
        })

        enableRemote(this.window.webContents)

        this.window.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'))

        this.window.webContents.setVisualZoomLevelLimits(1, 1)
        this.window.webContents.setZoomFactor(1)
        this.window.webContents.session.setPermissionCheckHandler(() => true)
        this.window.webContents.session.setDevicePermissionHandler(() => true)
        this.window.webContents.session.setSpellCheckerEnabled(false)

        if (process.platform === 'darwin') {
            this.touchBarControl = new TouchBar.TouchBarSegmentedControl({
                segments: [],
                change: index => this.send('touchbar-selection', index),
            })
            this.window.setTouchBar(new TouchBar({
                items: [this.touchBarControl],
            }))
        } else {
            this.window.setMenu(null)
        }

        this.setupWindowManagement()
        // Leave evidence even if no terminal ever sends the sweep IPC.
        logSweepEvent('sweep-ready')
        this.setupUpdater()

        this.ready = new Promise(resolve => {
            const listener = event => {
                if (event.sender === this.window?.webContents) {
                    ipcMain.removeListener('app:ready', listener as any)
                    resolve()
                }
            }
            ipcMain.on('app:ready', listener)
        })
    }

    /** Act only when the caption double click changed nothing — see `captionFallbackAction`. */
    private applyCaptionFallback (beforeMaximized: boolean): void {
        if (!this.window || this.window.isDestroyed()) {
            return
        }
        const action = captionFallbackAction({
            beforeMaximized,
            afterMaximized: this.window.isMaximized(),
            maximizable: this.window.isMaximizable(),
        })
        if (action === 'maximize') {
            this.window.maximize()
        } else if (action === 'restore') {
            this.window.unmaximize()
        }
    }

    makeMain (): void {
        this.isMainWindow = true
        this.window?.webContents.send('host:became-main-window')
    }

    /**
     * Ask the renderer what viewport it has *right now* — the sweep-stop read (t_b10bd9b5).
     *
     * Only the renderer can say whether the terminal got a layout at the new geometry, and only the
     * renderer's own `buildMeasurement` verdict counts here, so the sweep waits for the answer (or
     * for a named timeout) instead of hoping the 120ms poll lands well.
     */
    private askRendererToMeasure (caseId: string, attempt: number): Promise<any> {
        if (!this.window || this.window.isDestroyed()) {
            return Promise.resolve({ measured: false, note: 'the window is gone, so no viewport could be read' })
        }
        const requestId = `m${++this.measureReadSeq}`
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.measureReadReplies.delete(requestId)
                resolve({
                    measured: false,
                    note: `the renderer did not answer the ${caseId} read within ${MEASURE_STOP_REPLY_TIMEOUT_MS}ms`,
                })
            }, MEASURE_STOP_REPLY_TIMEOUT_MS)
            this.measureReadReplies.set(requestId, reply => {
                clearTimeout(timer)
                this.measureReadReplies.delete(requestId)
                resolve(reply)
            })
            this.window!.webContents.send('smartssh-measure-read', { requestId, caseId, attempt })
        })
    }

    /**
     * SMARTSSH_MEASURE=1: put the window at every case geometry in turn so the renderer can record
     * a real viewport for each, then restore the size the window had before the sweep.
     *
     * What a case becomes is decided by evidence, not by this method: the renderer reports the
     * viewport it actually sees, `buildMeasurement` marks the case `measured:true` only when that
     * viewport is the case geometry (+/-2 CSS px), and a window that cannot be resized (or that the
     * host clamps) leaves the case declared with a reason. Nothing here can fabricate a measurement.
     *
     * Each stop is confirmed before the window moves on: `onStop` asks the renderer and retries, so
     * a stop that is briefly unreadable (no layout yet) is read a few frames later instead of being
     * lost. A stop that stays unreadable keeps its own reason on the case.
     */
    private async runMeasurementSweep (): Promise<void> {
        if (this.measureSweepActive || this.measureSweepDone || !isMeasureEnabled(process.env)) {
            return
        }
        this.measureSweepActive = true
        let attempts = 0
        let measured = 0
        let of = 0
        try {
            const plan = measurementPlan(process.env)
            if (plan?.note) {
                console.warn('SmartSSH measurement: ' + plan.note)
                logSweepEvent('sweep-skipped', { note: plan.note })
            }
            if (!plan?.cases.length) {
                return
            }
            of = plan.cases.length
            for (let attempt = 1; attempt <= MEASURE_SWEEP_ATTEMPTS; attempt++) {
                attempts = attempt
                const original = measureSizeLabel(readContentSize(this.window))
                logSweepEvent('sweep-request', { attempt, cases: plan.cases.length, original })
                const result = await sweepWindowCases({
                    window: this.window,
                    cases: plan.cases,
                    settleMs: MEASURE_SETTLE_MS,
                    dwellMs: MEASURE_DWELL_MS,
                    onStop: ({ caseId }) => measureAtStop({
                        caseId,
                        attempts: MEASURE_STOP_ATTEMPTS,
                        retryMs: MEASURE_STOP_RETRY_MS,
                        read: (attempt: number) => this.askRendererToMeasure(caseId, attempt),
                    }),
                })
                for (const stop of result.stops) {
                    appendSweepLog(() => formatStop(stop))
                }
                if (!result.restored.ok) {
                    console.warn('SmartSSH measurement: ' + result.restored.note)
                }
                logSweepEvent('sweep-restored', { ok: result.restored.ok, actual: measureSizeLabel(result.restored.actual) })
                measured = result.stops.filter(stop => stop.reading?.measured === true).length
                of = result.stops.length
                logSweepEvent('sweep-attempt', { attempt, measured, of })
                if (measured > 0) {
                    break
                }
                if (attempt < MEASURE_SWEEP_ATTEMPTS) {
                    await new Promise(resolve => setTimeout(resolve, MEASURE_SWEEP_RETRY_MS))
                }
            }
        } catch (error) {
            console.warn('SmartSSH measurement sweep failed', error)
            logSweepEvent('sweep-error', { attempt: attempts, note: String(error) })
        } finally {
            this.measureSweepActive = false
            this.measureSweepDone = true
            logSweepEvent('sweep-done', { attempts, measured, of })
        }
    }

    /**
     * Windows 11 surface: Mica, the design's window material.
     *
     * `setBackgroundMaterial` exists only on win32 and throws where the compositor refuses (older
     * builds, remote sessions, basic display adapters). An uncaught throw here kills the window
     * before it is ever shown, so the call is guarded, the failure falls back to the solid token
     * colour, and the outcome is logged — acceptance evidence then says `mica: unsupported` instead
     * of a screenshot being read as proof of something the compositor never did.
     */
    private applyMica (): void {
        if (process.platform !== 'win32') {
            return
        }
        const win = this.window as (BrowserWindow & { setBackgroundMaterial?: (material: string) => void }) | undefined
        if (!win?.setBackgroundMaterial) {
            console.info('[smartssh] mica: unsupported (no setBackgroundMaterial)')
            return
        }
        try {
            win.setBackgroundMaterial('mica')
            console.info('[smartssh] mica: applied')
        } catch (error) {
            console.info(`[smartssh] mica: unsupported (${String((error as Error)?.message ?? error)})`)
            try {
                win.setBackgroundColor('#0f1115')
            } catch {
                // The constructor already set a background colour; a second failure changes nothing.
            }
        }
    }

    setVibrancy(enabled: boolean, type?: string, userRequested?: boolean): void {
        if (!this.window) {
            return
        }
        if (userRequested ?? true) {
            this.lastVibrancy = { enabled, type }
        }
        if (process.platform === 'win32') {
            if (isWindows11) {
                try {
                    this.window.setBackgroundMaterial(enabled ? 'acrylic' : 'none')
                    this.isFluentVibrancy = enabled
                } catch (error) {
                    console.error('Failed to set window acrylic', error)
                }
            } else {
                try {
                    this.window.blurType = enabled ? type === 'fluent' ? 'acrylic' : 'blurbehind' : null
                    this.window.setBlur?.(enabled)
                    this.isFluentVibrancy = enabled && type === 'fluent'
                } catch (error) {
                    console.error('Failed to set window blur', error)
                }
            }
        } else if (process.platform === 'linux') {
            this.window.setBackgroundColor(enabled ? '#00000000' : '#131d27')
            this.window.setBlur?.(enabled)
        } else {
            this.window.setVibrancy(enabled ? macOSVibrancyType : null)
        }
    }

    setDarkMode (mode: string): void {
        if (process.platform === 'darwin') {
            if ('light' === mode ) {
                nativeTheme.themeSource = 'light'
            } else if ('auto' === mode) {
                nativeTheme.themeSource = 'system'
            } else {
                nativeTheme.themeSource = 'dark'
            }
        }
    }

    focus (): void {
        this.window?.focus()
    }

    send (event: string, ...args: any[]): void {
        if (!this.window) {
            return
        }
        this.window.webContents.send(event, ...args)
        if (event === 'host:config-change') {
            this.configStore = args[0]
            this.enableDockedWindowStyles(this.isDockedOnTop())
        }
    }

    isDestroyed (): boolean {
        return !this.window || this.window.isDestroyed()
    }

    isFocused (): boolean {
        return this.window!.isFocused()
    }

    isVisible (): boolean {
        return this.window!.isVisible()
    }

    isDockedOnTop (): boolean {
        return this.isMainWindow && this.configStore.appearance?.dock && this.configStore.appearance?.dock !== 'off' && (this.configStore.appearance?.dockAlwaysOnTop ?? true)
    }

    async hide (): Promise<void> {
        if (!this.window) {
            return
        }
        if (process.platform === 'darwin') {
            // Lose focus
            Menu.sendActionToFirstResponder('hide:')
            // Don't disable docked window styles when hiding - keep dock hidden if feature is enabled
            if (this.isDockedOnTop()) {
                // Temporarily disable always-on-top and other properties while hidden
                if (this.window.isAlwaysOnTop()) {
                    this.window.setAlwaysOnTop(false)
                }
            }
        }
        this.window.blur()
        this.window.hide()
    }

    async show (): Promise<void> {
        if (!this.window) {
            return
        }        await this.enableDockedWindowStyles(this.isDockedOnTop())
        this.window.show()
        this.window.focus()
    }

    async present (): Promise<void> {
        if (!this.window) {
            return
        }
        await this.show()
        this.window.moveTop()
    }

    passCliArguments (argv: string[], cwd: string, secondInstance: boolean): void {
        const urlArg = argv.find(arg => isTabbyURL(arg))
        if (urlArg) {
            this.send('cli', parseTabbyURL(urlArg, cwd), cwd, secondInstance)
        } else {
            this.send('cli', parseArgs(argv, cwd), cwd, secondInstance)
        }
    }

    private async enableDockedWindowStyles (enabled: boolean) {
        if (!this.window) {
            return
        }
        if (process.platform === 'darwin') {
            if (enabled) {
                if (!this.dockHidden) {
                    app.dock?.hide()
                    this.dockHidden = true
                }
                this.window.setAlwaysOnTop(true, 'screen-saver', 1)
                if (!this.window.isVisibleOnAllWorkspaces()) {
                    this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
                }
                if (this.window.fullScreenable) {
                    this.window.setFullScreenable(false)
                }
            } else {
                if (this.dockHidden) {
                    await app.dock?.show()
                    this.dockHidden = false
                }
                if (this.window.isAlwaysOnTop()) {
                    this.window.setAlwaysOnTop(false)
                }
                if (this.window.isVisibleOnAllWorkspaces()) {
                    this.window.setVisibleOnAllWorkspaces(false)
                }
                if (!this.window.fullScreenable) {
                    this.window.setFullScreenable(true)
                }
            }
        }
    }

    private setupWindowManagement () {
        if (!this.window) {
            return
        }
        this.window.on('show', () => {
            this.visible.next(true)
            this.send('host:window-shown')
        })

        this.window.on('hide', () => {
            this.visible.next(false)
        })

        const moveSubscription = new Observable<void>(observer => {
            this.window?.on('move', () => observer.next())
        }).pipe(debounceTime(250)).subscribe(() => {
            this.send('host:window-moved')
        })

        this.window.on('closed', () => {
            moveSubscription.unsubscribe()
        })

        this.window.on('enter-full-screen', () => this.send('host:window-enter-full-screen'))
        this.window.on('leave-full-screen', () => this.send('host:window-leave-full-screen'))

        this.window.on('maximize', () => this.send('host:window-maximized'))
        this.window.on('unmaximize', () => this.send('host:window-unmaximized'))

        this.window.on('close', event => {
            if (!this.closing) {
                event.preventDefault()
                this.send('host:window-close-request')
                return
            }
            this.windowConfig.set('windowBoundaries', this.windowBounds)
            this.windowConfig.set('maximized', this.window!.isMaximized())
        })

        this.window.on('closed', () => {
            this.destroy()
        })

        this.window.on('resize', () => {
            // A measurement sweep moves the window through the case geometries on purpose; saving
            // those interim sizes would reopen the app (and the next run) at a measurement size.
            if (!this.window?.isMaximized() && !this.measureSweepActive) {
                this.windowBounds = this.window?.getBounds()
            }
        })

        this.window.on('move', () => {
            if (!this.window?.isMaximized()) {
                this.windowBounds = this.window?.getBounds()
            }
        })

        this.window.on('focus', () => {
            this.window?.flashFrame(false)
            this.send('host:window-focused')
            // Re-apply acrylic on Win11 when window gains focus
            if (isWindows11 && this.lastVibrancy?.enabled) {
                this.window?.setBackgroundMaterial('acrylic')
            }
        })

        this.window.on('blur', () => {
            // Re-apply acrylic on Win11 when window loses focus
            if (isWindows11 && this.lastVibrancy?.enabled) {
                this.window?.setBackgroundMaterial('acrylic')
            }
        })

        this.on('ready', () => {
            this.window?.webContents.send('start', {
                config: this.configStore,
                executable: app.getPath('exe'),
                windowID: this.window.id,
                isMainWindow: this.isMainWindow,
                userPluginsPath: this.application.userPluginsPath,
            })
        })

        this.on('window-minimize', () => {
            this.window?.minimize()
        })

        this.on('window-set-bounds', (_, bounds) => {
            this.window?.setBounds(bounds)
        })

        this.on('window-set-always-on-top', (_, flag) => {
            this.window?.setAlwaysOnTop(flag)
        })

        this.on('window-set-vibrancy', (_, enabled, type) => {
            this.setVibrancy(enabled, type)
        })

        this.on('window-set-dark-mode', (_, mode) => {
            this.setDarkMode(mode)
        })

        this.on('window-set-window-controls-color', (_, theme) => {
            if (process.platform === 'win32') {
                const symbolColor: string = theme.foreground
                try {
                    // No overlay is configured (the title bar is ours), so this is a no-op on a
                    // normal build; the guard is for Electron versions that throw instead of ignoring.
                    this.window?.setTitleBarOverlay(
                        {
                            symbolColor: symbolColor,
                            height: 32,
                        },
                    )
                } catch {
                    // Nothing to recolour: the renderer draws the controls.
                }
            }
        })

        this.on('window-set-title', (_, title) => {
            this.window?.setTitle(title)
        })

        this.on('window-bring-to-front', () => {
            if (this.window?.isMinimized()) {
                this.window.restore()
            }
            this.present()
        })

        this.on('window-close', () => {
            this.closing = true
            this.window?.close()
        })

        this.on('window-set-touch-bar', (_, segments, selectedIndex) => {
            this.touchBarControl.segments = segments.map(s => ({
                label: s.label,
                icon: s.hasActivity ? activityIcon : undefined,
            }))
            this.touchBarControl.selectedIndex = selectedIndex
        })

        // SMARTSSH_MEASURE=1: the renderer asks for one sweep as soon as a terminal tab can read
        // its viewport. The window is the measuring instrument, so it is moved through every case
        // geometry here; the renderer records what it really sees at each size.
        this.on('smartssh-measure-sweep', () => {
            void this.runMeasurementSweep()
        })

        // The renderer's answer to one stop read. The sweep is parked on this promise, so a stop
        // cannot move on before the reading (or the reason there is none) has arrived.
        this.on('smartssh-measure-reading', (_event, reply) => {
            if (!reply || typeof reply.requestId !== 'string') {
                return
            }
            const settle = this.measureReadReplies.get(reply.requestId)
            if (settle) {
                settle(reply)
            }
        })

        this.window.webContents.setWindowOpenHandler(() => {
            return { action: 'deny' }
        })

        this.on('window-set-disable-vibrancy-while-dragging', (_event, value) => {
            this.disableVibrancyWhileDragging = value && this.configStore.hacks?.disableVibrancyWhileDragging
        })

        let moveEndedTimeout: any = null
        const onBoundsChange = () => {
            if (!this.lastVibrancy?.enabled || !this.disableVibrancyWhileDragging || !this.isFluentVibrancy) {
                return
            }
            this.setVibrancy(false, undefined, false)
            if (moveEndedTimeout) {
                clearTimeout(moveEndedTimeout)
            }
            moveEndedTimeout = setTimeout(() => {
                this.setVibrancy(this.lastVibrancy!.enabled, this.lastVibrancy!.type)
            }, 50)
        }
        this.window.on('move', onBoundsChange)
        this.window.on('resize', onBoundsChange)

        this.on('window-set-traffic-light-position', (_event, x, y) => {
            this.window?.setWindowButtonPosition({ x, y })
        })

        this.on('window-set-opacity', (_event, opacity) => {
            this.window?.setOpacity(opacity)
        })

        this.on('window-set-progress-bar', (_, value) => {
            this.window?.setProgressBar(value, { mode: value < 0 ? 'none' : 'normal' })
        })

        this.on('window-flash-frame', () => {
            if (this.window && !this.window.isFocused()) {
                this.window.flashFrame(true)
            }
        })
    }

    on (event: string, listener: (...args: any[]) => void): void {
        ipcMain.on(event, (e, ...args) => {
            if (!this.window || e.sender !== this.window.webContents) {
                return
            }
            listener(e, ...args)
        })
    }

    private setupUpdater () {
        autoUpdater.autoDownload = true
        autoUpdater.autoInstallOnAppQuit = true

        autoUpdater.on('update-available', () => {
            this.send('updater:update-available')
        })

        autoUpdater.on('update-not-available', () => {
            this.send('updater:update-not-available')
        })

        autoUpdater.on('error', err => {
            this.send('updater:error', err)
        })

        autoUpdater.on('update-downloaded', () => {
            this.send('updater:update-downloaded')
        })

        this.on('updater:check-for-updates', () => {
            // R2: `checkForUpdates()` returns a promise and used to be started bare. A 404 for
            // `latest.yml` (the normal answer for this fork) became `unhandledRejection` in the
            // main process — logged 5 times in data/main-process-errors.log on VM 210. The result
            // is already delivered through the `error` event below, so only the rejection needs a
            // handler: no second copy of the error, no unhandled rejection.
            autoUpdater.checkForUpdates().catch(error => {
                this.send('updater:error', error)
            })
        })

        this.on('updater:quit-and-install', () => {
            autoUpdater.quitAndInstall()
        })
    }

    private destroy () {
        this.window = undefined
        this.closed.next()
        this.visible.complete()
        this.closed.complete()
    }
}
