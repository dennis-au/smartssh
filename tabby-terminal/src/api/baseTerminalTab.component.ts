import { Observable, Subject, first, auditTime, debounce, interval } from 'rxjs'
import { Spinner } from 'cli-spinner'
import colors from 'ansi-colors'
import { NgZone, OnInit, OnDestroy, Injector, ViewChild, HostBinding, Input, ElementRef, InjectFlags, Component } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { trigger, transition, style, animate, AnimationTriggerMetadata } from '@angular/animations'
import { AppService, ConfigService, BaseTabComponent, HostAppService, HotkeysService, NotificationsService, Platform, LogService, Logger, TabContextMenuItemProvider, SplitTabComponent, SubscriptionContainer, MenuItemOptions, PlatformService, HostWindowService, ResettableTimeout, TranslateService, ThemesService, FullyDefined } from 'tabby-core'

import { BaseSession } from '../session'

import { Frontend } from '../frontends/frontend'
import { XTermFrontend, XTermWebGLFrontend } from '../frontends/xtermFrontend'
import { shouldUseWebGL } from '../frontends/webglSupport'
import { ResizeEvent, BaseTerminalProfile } from './interfaces'
import { TerminalDecorator } from './decorator'
import { SearchPanelComponent } from '../components/searchPanel.component'
import { SmartSSHConsentComponent } from '../components/smartsshConsent.component'
import { MultifocusService } from '../services/multifocus.service'
import { getTerminalBackgroundColor } from '../helpers'
import { createProposalService } from '../../../smartssh/app/proposalService.mjs'
import { createProposalActions } from '../../../smartssh/app/barActions.mjs'
import { isMeasureEnabled } from '../../../smartssh/app/metricsPath.mjs'
import { createRelayBridge, createRelayBridgeFromEnv } from '../../../smartssh/app/relayBridge.mjs'
import { createRelayClientFromConfig } from '../../../smartssh/app/relayClient.mjs'
import { createRewireSession } from '../../../smartssh/app/relayRewireSession.mjs'
import { getSharedRelayRewireHub } from '../../../smartssh/app/relayRewire.mjs'
import { readHermesSettings, relayOverrideFromSettings } from '../../../smartssh/app/hermesSettings.mjs'
import { createConfirmText } from '../../../smartssh/app/consentDialog.mjs'
import { createRelayWork } from '../../../smartssh/app/relayWork.mjs'
import { attachContextPush, createContextPusher } from '../../../smartssh/app/contextPusher.mjs'
import { MAX_LINES } from '../../../smartssh/core/pushPayload.mjs'
import { ALLOWLIST_ENV, checkTarget } from '../../../smartssh/core/allowlist.mjs'
import {
    createAllowlistReader, persistAllowlist, readStoredAllowlist, resolveAllowlist, subscribeAllowlistChanged,
} from '../../../smartssh/app/allowlistStore.mjs'
import { runTask } from '../../../smartssh/app/safeTask.mjs'
import { registrationFor, tabTarget } from '../../../smartssh/core/tabTarget.mjs'
import { lockedNotice, rejectionNotice } from '../../../smartssh/core/rejectionNotice.mjs'
import { addTargetToText } from '../../../smartssh/core/allowlistSettings.mjs'
import { promptSample } from '../../../smartssh/core/promptSample.mjs'
import { trustChip } from '../../../smartssh/core/trustChip.mjs'
import { createEscapeSkip } from '../../../smartssh/core/escapeSkip.mjs'
import { createHeartbeat } from '../../../smartssh/app/heartbeat.mjs'
import { createRelaySupervisor } from '../../../smartssh/app/relaySupervisor.mjs'
import { connectionChip } from '../../../smartssh/core/connectionChip.mjs'


const INACTIVE_TAB_UNLOAD_DELAY = 1000 * 30
const OSC_FOCUS_IN = Buffer.from('\x1b[I')
const OSC_FOCUS_OUT = Buffer.from('\x1b[O')

/**
 * SMARTSSH_MEASURE=1: the measurement sweep is requested once per app, from the first terminal tab
 * that can actually read a viewport. Requesting it earlier would resize a window nothing is
 * measuring yet; requesting it per tab would flash the window for every new tab.
 */
let smartSSHMeasureSweepRequested = false

/**
 * A class to base your custom terminal tabs on
 */
@Component({ template: '' })
export class BaseTerminalTabComponent<P extends BaseTerminalProfile> extends BaseTabComponent implements OnInit, OnDestroy {
    static template: string = require('../components/baseTerminalTab.component.pug')
    static styles: string[] = [require('../components/baseTerminalTab.component.scss')]
    static animations: AnimationTriggerMetadata[] = [
        trigger('toolbarSlide', [
            transition(':enter', [
                style({
                    transform: 'translateY(-25%)',
                    opacity: '0',
                }),
                animate('100ms ease-out', style({
                    transform: 'translateY(0%)',
                    opacity: '1',
                })),
            ]),
            transition(':leave', [
                animate('100ms ease-out', style({
                    transform: 'translateY(-25%)',
                    opacity: '0',
                })),
            ]),
        ]),
        trigger('panelSlide', [
            transition(':enter', [
                style({
                    transform: 'translateY(25%)',
                    opacity: '0',
                }),
                animate('100ms ease-out', style({
                    transform: 'translateY(0%)',
                    opacity: '1',
                })),
            ]),
            transition(':leave', [
                animate('100ms ease-out', style({
                    transform: 'translateY(25%)',
                    opacity: '0',
                })),
            ]),
        ]),
    ]

    session: BaseSession|null = null
    savedState?: any
    savedStateIsLive = false

    @Input() zoom = 0

    /** SmartSSH approval bar. null means "no proposal", so the row is not rendered at all. */
    smartsshProposal: any = null

    /**
     * Latest prompt token learned by a SmartSSH push, and whether the relay proved it with two
     * agreeing samples. Empty/untrusted keeps the gate fail-closed: no token, no proposal.
     */
    smartsshProposalToken = ''
    smartsshProposalTokenTrusted = false

    /** Mirrors the live trust level for the tab chip. Armed = the relay verified the prompt token. */
    smartsshArmed = false
    /**
     * The chip's trust claim, always the level the proposal service reports (never a literal).
     * The old template hard-wrote an auto-run trust level and its 「唯讀自動 · 已武裝」 text, which
     * claimed auto-run while the app only ever reaches trust `propose` (t_fc6c07a7).
     */
    smartsshTrust = 'off'
    /** Chip text derived from the same live level by trustChip(). */
    smartsshTrustLabel = trustChip({ armed: false }).label
    /** Relay work loop: the only inbound channel this tab has (context requests + proposals). */
    private smartsshRelayWork: any = null
    /**
     * Outbound side of the same relay: this tab's window is pushed whenever the terminal produces
     * output. Without it the relay only ever learned a tab's context when somebody asked, so
     * `line_count`/`prompt` sat at the first snapshot for ever (t_be4c2c0d).
     */
    private smartsshContextPusher: any = null
    private smartsshContextUnsubscribe: (() => void)|null = null
    /** A line was submitted since the last prompt sample: samples are only taken right after Enter. */
    private smartsshFeedSinceSample = false
    /** G7: the one Esc handler for this tab (latching; shares the 略過 button's path). */
    private smartsshEscapeSkip: any = null
    /** R1: the tab's liveness beat. Owned by the supervisor; never started on its own. */
    private smartsshHeartbeat: any = null
    /** R2: reconnect + re-register + re-push. The only repair path. */
    private smartsshRelaySupervisor: any = null
    /** The relay connection chip's state, rendered next to the trust chip. */
    smartsshConnection = 'connecting'
    smartsshConnectionLabel = connectionChip({ state: 'connecting' }).label

    /** The only writer of `smartsshProposal`; see startSmartSSHProposal(). */
    private smartsshProposalService: any = null
    private smartsshProposalUnsubscribe: (() => void)|null = null
    private smartsshMeasurementReadUnsubscribe: (() => void)|null = null
    /**
     * The bar's 批准 / 唔好 buttons. One implementation (smartssh/app/barActions.mjs) shared by the
     * DOM binding and the headless tests, so the click cannot be "wired" in the pug and absent here.
     * Null until the proposal service starts; a click before then is a no-op, never a throw.
     */
    private smartsshProposalActions: any = null
    /**
     * The proposal's relay target, as the inbox poll reported it. This is the allowlist a 批准 click
     * is checked against: a proposal addressed to another tab/session must not run here.
     */
    private smartsshProposalTarget: {tabId: string, sessionId: string} = { tabId: '', sessionId: '' }
    /**
     * Machine-readable record of every 批准/唔好 click — dispatched or refused — for the acceptance
     * run. Fixed key set, no command text, no token: see actionRecord() in barActions.mjs.
     */
    smartsshActionLog: any[] = []
    /**
     * The visible refusal notice (agent command path, 2026-12-04).
     *
     * A proposal whose target is not in the operator's allowlist is rejected back to the relay by
     * relayWork — correctly — but until this field existed the window said nothing at all: the PM
     * read `target_not_allowed` while the operator saw no bar and no reason. Non-null means the row
     * is rendered with the target, the sentence and the 「加入允許」 action.
     */
    smartsshNotice: any = null
    /** Subscription to allowlist saves, so a rejection the save just fixed is cleared. */
    private smartsshAllowlistUnsubscribe: (() => void)|null = null
    /**
     * Relay side of the same feature: model events -> relay v2 HTTP calls. Null when the relay is
     * not configured or failed to start; the bar then shows `offline` and the app still works.
     */
    private smartsshRelayBridge: any = null
    /** The relay this tab is bound to right now (identity only; the token never reaches the DOM). */
    smartsshRelayUrl = ''
    /** F1: the save → detach → handshake → attach session; null before the relay exists. */
    private smartsshRewireSession: any = null
    private smartsshRelayContext = { proposalId: '', tabId: '', sessionId: '' }
    private smartsshRelayConfirmCode = ''
    private smartsshRelayLocalId =
        (globalThis as any).crypto?.randomUUID?.() ?? `smartssh-${Date.now()}-${Math.floor(Math.random() * 1e9)}`

    @Input() showSearchPanel = false

    /** @hidden */
    @ViewChild('content') content

    /** @hidden */
    @HostBinding('style.background-color') backgroundColor: string|null = null

    /** @hidden */
    @HostBinding('class.toolbar-enabled') enableToolbar = false

    /** @hidden */
    @HostBinding('class.toolbar-pinned') pinToolbar = false

    /** @hidden */
    @HostBinding('class.toolbar-revealed') revealToolbar = false

    frontend?: Frontend

    /** @hidden */
    frontendIsReady = false

    frontendReady = new Subject<void>()
    size: ResizeEvent

    profile: FullyDefined<P>

    /**
     * Enables normal passthrough from session output to terminal input
     */
    enablePassthrough = true

    /**
     * Disables display of dynamic window/tab title provided by the shell
     */
    disableDynamicTitle = false

    alternateScreenActive = false

    @ViewChild(SearchPanelComponent, { 'static': false }) searchPanel?: SearchPanelComponent

    // Deps start
    config: ConfigService
    element: ElementRef
    protected zone: NgZone
    protected app: AppService
    protected hostApp: HostAppService
    protected hotkeys: HotkeysService
    protected platform: PlatformService
    protected notifications: NotificationsService
    protected log: LogService
    protected decorators: TerminalDecorator[] = []
    protected contextMenuProviders: TabContextMenuItemProvider[]
    protected hostWindow: HostWindowService
    protected translate: TranslateService
    protected multifocus: MultifocusService
    protected themes: ThemesService
    // Deps end

    protected logger: Logger
    protected output = new Subject<string>()
    protected binaryOutput = new Subject<Buffer>()
    protected sessionChanged = new Subject<BaseSession|null>()
    protected recentInputs = ''
    private bellPlayer: HTMLAudioElement
    private termContainerSubscriptions = new SubscriptionContainer()
    private sessionHandlers = new SubscriptionContainer()
    private spinner = new Spinner({
        stream: {
            write: x => {
                try {
                    if (!this.frontend) {
                        return
                    }
                    this.writeRaw(x)
                } catch {
                    this.spinner.stop()
                }
            },
        },
    })

    private spinnerActive = false
    private spinnerPaused = false
    private toolbarRevealTimeout = new ResettableTimeout(() => {
        this.revealToolbar = false
    }, 1000)

    private frontendWriteLock = Promise.resolve()

    get input$ (): Observable<Buffer> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }
        return this.frontend.input$
    }

    get output$ (): Observable<string> { return this.output }
    get binaryOutput$ (): Observable<Buffer> { return this.binaryOutput }

    get resize$ (): Observable<ResizeEvent> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }
        return this.frontend.resize$
    }

    get alternateScreenActive$ (): Observable<boolean> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }
        return this.frontend.alternateScreenActive$
    }

    get frontendReady$ (): Observable<void> { return this.frontendReady }

    get sessionChanged$ (): Observable<BaseSession|null> { return this.sessionChanged }

    constructor (protected injector: Injector) {
        super(injector)

        this.config = injector.get(ConfigService)
        this.element = injector.get(ElementRef)
        this.zone = injector.get(NgZone)
        this.app = injector.get(AppService)
        this.hostApp = injector.get(HostAppService)
        this.hotkeys = injector.get(HotkeysService)
        this.platform = injector.get(PlatformService)
        this.notifications = injector.get(NotificationsService)
        this.log = injector.get(LogService)
        this.decorators = injector.get<any>(TerminalDecorator, null, InjectFlags.Optional) as TerminalDecorator[]
        this.contextMenuProviders = injector.get<any>(TabContextMenuItemProvider, null, InjectFlags.Optional) as TabContextMenuItemProvider[]
        this.hostWindow = injector.get(HostWindowService)
        this.translate = injector.get(TranslateService)
        this.multifocus = injector.get(MultifocusService)
        this.themes = injector.get(ThemesService)

        this.logger = this.log.create('baseTerminalTab')
        this.setTitle(this.translate.instant('Terminal'))

        this.subscribeUntilDestroyed(this.hotkeys.unfilteredHotkey$, async hotkey => {
            if (!this.hasFocus) {
                return
            }
            if (hotkey === 'search') {
                this.showSearchPanel = true
                setImmediate(() => {
                    const input = this.element.nativeElement.querySelector('.search-input')
                    const selectedText = (this.frontend?.getSelection() ?? '').trim()
                    if (input && selectedText.length) {
                        input.value = selectedText
                    }

                    input?.focus()
                    input?.select()
                })
            }
        })

        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, async hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'ctrl-c':
                    if (this.frontend?.getSelection()) {
                        this.frontend.copySelection()
                        this.frontend.clearSelection()
                        this.notifications.notice(this.translate.instant('Copied'))
                    } else {
                        this.forEachFocusedTerminalPane(tab => tab.sendInput('\x03'))
                    }
                    break
                case 'copy':
                    this.frontend?.copySelection()
                    this.frontend?.clearSelection()
                    this.notifications.notice(this.translate.instant('Copied'))
                    break
                case 'paste':
                    this.forEachFocusedTerminalPane(tab => tab.paste())
                    break
                case 'select-all':
                    this.frontend?.selectAll()
                    break
                case 'switch-meta-option': {
                    const altIsMeta = !this.config.store.terminal.altIsMeta
                    this.config.store.terminal.altIsMeta = altIsMeta
                    this.config.save()
                    // no config.changed$ listener here - re-apply to this tab now, others on focus
                    this.configure()
                    this.notifications.notice(this.translate.instant(
                        altIsMeta ? 'Option key now sends Meta' : 'Option key now sends its normal character',
                    ))
                    break
                }
                case 'clear':
                    this.forEachFocusedTerminalPane(tab => {
                        const tabProfile = tab.profile
                        const shellType: string = tabProfile.options?.shellType ?? ''
                        const shellArgs: string[] = tabProfile.options?.args ?? []
                        if (this.hostApp.platform === Platform.Windows && (shellType === 'powershell' || shellArgs.some(arg => arg.includes('clink')))) {
                            // Windows PowerShell and cmd(Clink): send Ctrl+L to PTY (natively clears)
                            tab.sendInput('\x0c')
                        } else {
                            // Windows cmd(stock) and macOS/Linux: clear xterm buffer only
                            tab.frontend?.clear()
                        }
                    })
                    break
                case 'zoom-in':
                    this.forEachFocusedTerminalPane(tab => tab.zoomIn())
                    break
                case 'zoom-out':
                    this.forEachFocusedTerminalPane(tab => tab.zoomOut())
                    break
                case 'reset-zoom':
                    this.forEachFocusedTerminalPane(tab => tab.resetZoom())
                    break
                case 'previous-word':
                    this.forEachFocusedTerminalPane(tab => {
                        tab.sendInput({
                            [Platform.Windows]: '\x1b[1;5D',
                            [Platform.macOS]: '\x1bb',
                            [Platform.Linux]: '\x1bb',
                        }[this.hostApp.platform])
                    })
                    break
                case 'next-word':
                    this.forEachFocusedTerminalPane(tab => {
                        tab.sendInput({
                            [Platform.Windows]: '\x1b[1;5C',
                            [Platform.macOS]: '\x1bf',
                            [Platform.Linux]: '\x1bf',
                        }[this.hostApp.platform])
                    })
                    break
                case 'delete-line':
                    this.forEachFocusedTerminalPane(tab => {
                        tab.sendInput('\x1bw')
                    })
                    break
                case 'delete-previous-word':
                    this.forEachFocusedTerminalPane(tab => {
                        tab.sendInput('\u0017')
                    })
                    break
                case 'delete-next-word':
                    this.forEachFocusedTerminalPane(tab => {
                        tab.sendInput({
                            [Platform.Windows]: '\x1bd\x1b[3;5~',
                            [Platform.macOS]: '\x1bd',
                            [Platform.Linux]: '\x1bd',
                        }[this.hostApp.platform])
                    })
                    break
                case 'insert-new-line':
                    this.forEachFocusedTerminalPane(tab => {
                        tab.sendInput('\x1b\r')
                    })
                    break
                case 'copy-current-path':
                    this.copyCurrentPath()
                    break
                case 'scroll-to-top':
                    this.frontend?.scrollToTop()
                    break
                case 'scroll-page-up':
                    this.frontend?.scrollPages(-1)
                    break
                case 'scroll-up':
                    this.frontend?.scrollLines(-1)
                    break
                case 'scroll-down':
                    this.frontend?.scrollLines(1)
                    break
                case 'scroll-page-down':
                    this.frontend?.scrollPages(1)
                    break
                case 'scroll-to-bottom':
                    this.frontend?.scrollToBottom()
                    break
            }
        })

        this.bellPlayer = document.createElement('audio')
        this.bellPlayer.src = require('../bell.ogg')
        this.bellPlayer.load()

        this.contextMenuProviders.sort((a, b) => a.weight - b.weight)
    }

    /** @hidden */
    ngOnInit (): void {
        this.pinToolbar = this.enableToolbar && (window.localStorage.pinTerminalToolbar ?? 'true') === 'true'

        this.focused$.subscribe(() => {
            this.configure()
            this.frontend?.focus()
        })

        this.subscribeUntilDestroyed(this.platform.themeChanged$, () => {
            this.configure()
        })

        const cls: new (..._) => Frontend = shouldUseWebGL(
            this.config.store.terminal.frontend,
            this.config.store.hacks.disableGPU,
        ) ? XTermWebGLFrontend : XTermFrontend
        this.frontend = new cls(this.injector)

        this.frontendReady$.pipe(first()).subscribe(() => {
            this.onFrontendReady()
        })

        this.frontend.resize$.pipe(first()).subscribe(async ({ columns, rows }) => {
            this.size = { columns, rows }
            this.frontendReady.next()
            this.frontendReady.complete()

            this.config.enabledServices(this.decorators).forEach(decorator => {
                try {
                    decorator.attach(this)
                } catch (e) {
                    this.logger.warn('Decorator attach() throws', e)
                }
            })

            setTimeout(() => {
                // Send the *current* size, not the one captured when the frontend
                // first reported: if the layout settles to a different size while
                // the session is still connecting, the captured value would arrive
                // last and revert the pty to a stale geometry, permanently
                // desyncing the shell's idea of the terminal size (#11759).
                if (this.session) {
                    this.session.resize(this.size.columns, this.size.rows)
                }
            }, 1000)

            this.session?.releaseInitialDataBuffer()
            this.sessionChanged$.subscribe(() => {
                this.session?.releaseInitialDataBuffer()
            })
        })

        this.alternateScreenActive$.subscribe(x => {
            this.alternateScreenActive = x
        })

        setImmediate(async () => {
            if (this.hasFocus) {
                await this.frontend?.attach(this.content.nativeElement, this.profile)
                this.frontend?.configure(this.profile)
            } else {
                this.focused$.pipe(first()).subscribe(async () => {
                    await this.frontend?.attach(this.content.nativeElement, this.profile)
                    this.frontend?.configure(this.profile)
                })
            }
        })

        this.attachTermContainerHandlers()

        this.configure()

        setTimeout(() => {
            this.binaryOutput$.subscribe(() => {
                this.displayActivity()
            })
        }, 1000)

        this.frontend.bell$.subscribe(() => {
            if (this.config.store.terminal.bell === 'visual') {
                this.frontend?.visualBell()
            }
            if (this.config.store.terminal.bell === 'audible') {
                this.bellPlayer.play()
            }
            if (this.config.store.terminal.bellFlashFrame) {
                this.hostWindow.flashFrame()
            }
            if (!this.hasFocus) {
                this.displayActivity()
            }
        })

        this.frontend.focus()

        this.blurred$.subscribe(() => {
            this.multifocus.cancel()
        })

        this.visibility$
            .pipe(debounce(visibility => interval(visibility ? 0 : INACTIVE_TAB_UNLOAD_DELAY)))
            .subscribe(visibility => {
                if (visibility && this.frontend instanceof XTermFrontend) {
                    this.frontend.reactivate()
                }
            })
    }

    protected onFrontendReady (): void {
        this.frontendIsReady = true
        if (this.savedState) {
            this.frontend!.restoreState(this.savedState)
            if (!this.savedStateIsLive) {
                this.frontend!.write('\r\n\r\n')
                this.frontend!.write(colors.bgWhite.black(' * ') + colors.bgBlackBright.white(' History restored '))
                this.frontend!.write('\r\n\r\n')
            }
        }

        this.input$.subscribe(data => {
            this.recentInputs += data
            this.recentInputs = this.recentInputs.substring(this.recentInputs.length - 32)
        })

        this.startSmartSSHProposal()
    }

    /**
     * SmartSSH: attach the proposal producer to this tab's xterm buffer.
     *
     * Before this, `smartsshProposal` was declared and never assigned, so `smartssh-bar` in
     * baseTerminalTab.component.pug could never render and the whole feature was dead in the
     * shipped exe. The service is now the single writer of that field: it reads the real buffer,
     * runs the gate and the settler from smartssh/core, and publishes a model that has already
     * passed `barModel()`. A null model unmounts the bar (no `*ngIf` change needed).
     */
    protected startSmartSSHProposal (): void {
        if (this.smartsshProposalService) {
            return
        }
        const xterm = (this.frontend as any)?.xterm
        if (!xterm) {
            return
        }
        // One switch name (SMARTSSH_MEASURE) and a path rooted at the exe directory — the same
        // rules `windows-checklist.ps1` reads. A renderer may have no `process` at all.
        const env: Record<string, string|undefined> = (globalThis as any).process?.env ?? {}
        try {
            this.smartsshProposalService = createProposalService({
                buffer: () => this.smartSSHBuffer(),
                token: { token: this.smartsshProposalToken, tokenTrusted: this.smartsshProposalTokenTrusted },
                clock: { now: () => Date.now() },
                intervalMs: 120,
                autoRun: 'off', // the renderer may never arm auto-run on its own
                // Path is resolved by the service at flush time (SMARTSSH_MEASURE_PATH, else
                // <exe dir>/data/metrics.json), so a renderer without process.execPath still runs.
                metrics: isMeasureEnabled(env),
                measurement: (caseId: string) => this.measureSmartSSHCase(caseId),
                // A metrics failure used to be a closure variable nobody read: with SMARTSSH_MEASURE=1
                // the app simply wrote no file and said nothing (t_a9339181). Now the reason reaches
                // the app log and the renderer console, so an acceptance run can read it instead of
                // guessing from an absent file.
                onMetricsError: (error: any, info: any) => {
                    const message = `SmartSSH UI metrics ${info?.where ?? 'write'} failed: ${error?.message ?? String(error)}`
                    this.logger.warn(message)
                    console.error(message)
                },
            })
        } catch (error) {
            this.logger.warn('SmartSSH proposal service failed to start', error)
            this.smartsshProposalService = null
            return
        }
        this.smartsshProposalUnsubscribe = this.smartsshProposalService.subscribe((model: any) => {
            this.zone.run(() => {
                this.smartsshProposal = model
                this.syncSmartSSHChip()
            })
        })
        // SMARTSSH_MEASURE=1: the main process stops the window at a case geometry and asks *this*
        // tab for the viewport it has right then. The sweep waits for the answer, so the stop is
        // confirmed instead of sampled (t_b10bd9b5); the 120ms poll is only a second pair of eyes.
        if (isMeasureEnabled(env)) {
            try {
                const subscription = this.hostApp.measurementReadRequest$.subscribe((request: any) => {
                    this.answerSmartSSHMeasurementRead(request)
                })
                this.smartsshMeasurementReadUnsubscribe = () => subscription.unsubscribe()
            } catch (error) {
                this.logger.warn('SmartSSH measurement read requests are unavailable', error)
            }
        }
        // SMARTSSH_MEASURE=1: a tab with a live xterm can answer a stop read right away. The sweep
        // must not depend on a published bar model: without a relay the model stays null, and
        // publish(null) notifies nobody. On VM 210 that left all five runs at 1/3 measured.
        if (isMeasureEnabled(env) && !smartSSHMeasureSweepRequested) {
            smartSSHMeasureSweepRequested = true
            try {
                this.hostApp.requestMeasurementSweep()
            } catch (error) {
                this.logger.warn('SmartSSH measurement sweep request failed', error)
            }
        }
        // Relay transport for the same model events. The operator's saved selection (Settings →
        // 「Hermes 連線」) decides the endpoint and token; when nothing is selected the explicit
        // SMARTSSH_RELAY_URL/RELAY_TOKEN switches still apply, and with neither the bridge is null
        // and offline. The terminal keeps working in every one of those cases.
        let hermesConnectionOverrides: any = {}
        try {
            hermesConnectionOverrides = relayOverrideFromSettings({ settings: readHermesSettings({}) })
        } catch (error) {
            // A settings file the renderer cannot read must leave the env path intact, not throw.
            hermesConnectionOverrides = {}
        }
        try {
            this.smartsshRelayBridge = createRelayBridgeFromEnv({
                service: this.smartsshProposalService,
                env: (globalThis as any).process?.env ?? {},
                override: hermesConnectionOverrides,
                proposalId: () => this.smartsshRelayContext.proposalId,
                tabId: () => this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
                sessionId: () => this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
                confirmCode: () => this.smartsshRelayConfirmCode,
            })
            this.smartsshRelayBridge.start()
        } catch (error) {
            this.logger.warn('SmartSSH relay bridge failed to start', error)
            this.smartsshRelayBridge = null
        }
        // F1: the status bar's relay line is written from the client that is ACTUALLY in use
        // (attachSmartSSHRelay), never from the settings file the operator may have just replaced.
        // The buttons. Built with the same service the bar subscribes to, so a click moves the one
        // state machine the relay bridge watches: approve -> executing -> command.dispatch.
        try {
            this.smartsshProposalActions = createProposalActions({
                service: this.smartsshProposalService,
                proposalId: () => this.smartsshRelayContext.proposalId,
                // The proposal's own relay identity (who it was pushed for) versus this tab's.
                target: () => ({
                    proposalId: this.smartsshRelayContext.proposalId,
                    tabId: this.smartsshProposalTarget.tabId,
                    sessionId: this.smartsshProposalTarget.sessionId,
                }),
                own: () => ({
                    tabId: this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
                    sessionId: this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
                }),
                // An approved command must actually run: the bytes go to this tab's pty. sendInput()
                // announces the feed to the settler in the same call, so the settle window starts
                // from the byte that reached the shell. No session means no shell to run it in, and
                // the click is refused before the bar can claim 執行中.
                canFeed: () => !!this.session,
                feed: (command: string) => this.sendInput(command + '\r'),
                record: (entry: any) => this.recordSmartSSHAction(entry),
            })
        } catch (error) {
            this.logger.warn('SmartSSH approval actions failed to start', error)
            this.smartsshProposalActions = null
        }
        this.smartsshProposalService.start()
        try {
            const relayClient = (this.smartsshRelayBridge as any)?.client
            if (relayClient) {
                this.attachSmartSSHRelay(relayClient)
            }
            // F1: 儲存 in Settings must rewire THIS window, not only the file on disk. The hub owns
            // the save → handshake sequence; this tab only says how to stop, how to reset its prompt
            // tracking, and how to build+register the new client.
            this.smartsshRewireSession = createRewireSession({
                hub: getSharedRelayRewireHub(),
                detach: () => this.detachSmartSSHRelay(),
                resetPrompt: () => this.resetSmartSSHPromptTracking(),
                attach: (config: any) => this.attachSmartSSHRelayConnection(config),
                onState: (chip: any) => this.zone.run(() => this.applySmartSSHConnectionChip(chip)),
                logger: (message: string) => this.logger.warn(message),
            })
        } catch (error) {
            this.logger.warn('SmartSSH relay work failed to start', error)
        }
    }

    /**
     * Wire the whole relay stack for one client: inbound work poll, outbound context push, the beat
     * and the repair loop. Called once at tab start and again after every save (F1) — one code path,
     * so a rewired tab is indistinguishable from a freshly started one.
     */
    protected attachSmartSSHRelay (relayClient: any): void {
        this.smartsshRelayWork = createRelayWork({
            client: relayClient,
            service: this.smartsshProposalService,
            tabId: () => this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
            sessionId: () => this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
            host: () => this.smartSSHHost(),
            // The ledger entry an SSH tab registers: the real host, and the port/user that go with
            // it, so `/v1/tabs` names the machine the operator is actually on (never `local`).
            registration: () => registrationFor(this.smartSSHTarget()),
            // The operator's allowlist, live: `createAllowlistReader` reads the saved Settings value
            // (app config) on every poll, and a non-blank SMARTSSH_ALLOWED_TARGETS overrides and
            // locks it. There is no snapshot anywhere, so a save is in force for the next proposal
            // without a restart (agent command path, 2026-12-04).
            allowlist: createAllowlistReader({ config: this.config }),
            // The target this tab actually is — real host/port/user for an SSH tab, `local` for a
            // local shell. The allowlist compares against this, so it must not be a placeholder.
            target: () => this.smartSSHTarget(),
            capture: () => this.smartSSHWindow(),
            sample: () => this.takeSmartSSHPromptSample(),
            // Contract v3: one terminal-text read needs the consent of the person who owns
            // this terminal, and this is the only place the app can ask. The port resolves
            // the literal `true` only from 「允許讀取一次」; a 拒絕 click, Esc, the close box,
            // a thrown render or a missing modal service is a decline — the rule lives in
            // smartssh/app/consentDialog.mjs so node can prove it (consentDialog.test.mjs).
            confirmText: createConfirmText({
                open: async ({ prompt }: any) => {
                    const modal = this.injector.get(NgbModal, null, InjectFlags.Optional)
                    if (!modal) {
                        throw new Error('consent dialog service is not available')
                    }
                    const ref = modal.open(SmartSSHConsentComponent, {
                        backdrop: 'static',
                        keyboard: true,
                        size: 'lg',
                    })
                    ref.componentInstance.prompt = prompt
                    return await ref.result
                },
            }),
            // ONE writer: the relay's echo reaches the app through setSmartSSHProposalToken().
            apply: (token: string, trusted: boolean) => this.setSmartSSHProposalToken(token, trusted),
            onProposal: (item: any, from?: any) => this.onSmartSSHRelayProposal(item, from),
            pollMs: 1000,
            onEvent: (event: any) => {
                if (event?.type === 'prompt' || event?.type === 'push') {
                    this.zone.run(() => {
                        this.syncSmartSSHChip()
                    })
                }
                // A refusal the operator would otherwise never see: a proposal for a target outside
                // the allowlist is answered to the relay, and this window says so out loud, with
                // 「加入允許」 one click away. Silent rejection is the defect this card fixes.
                if (event?.type === 'proposal_rejected') {
                    this.zone.run(() => this.showSmartSSHRejection(event))
                }
                // A failed inbox poll is the same fact as a failed beat: the relay is gone.
                // Hand it to the one repair loop instead of letting each caller retry alone.
                if (event?.type === 'error') {
                    this.smartsshRelaySupervisor?.noteFailure({ code: event.code })
                }
            },
        })
        this.smartsshRelayWork.start()
        this.attachSmartSSHAllowlistChanges()
        // The push side of the same connection. It is created here, next to the client it
        // uses, and it is attached to `session.output$` below — never to the proposal model,
        // which publishes only when a proposal exists.
        this.smartsshContextPusher = createContextPusher({
            client: relayClient,
            capture: () => this.smartSSHWindow(),
            sample: () => this.takeSmartSSHPromptSample(),
            tabId: () => this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
            sessionId: () => this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
            host: () => this.smartSSHHost(),
            trigger: 'output',
            onEvent: (event: any) => {
                if (event?.type === 'push') {
                    this.zone.run(() => this.syncSmartSSHChip())
                }
            },
        })
        this.attachSmartSSHContextPush()
        // R1 (UAT F1): the tab beats every <= 5 s whether or not it outputs anything, so a
        // tab sitting at a prompt is not mistaken for a dead app. The beat is liveness only.
        this.smartsshHeartbeat = createHeartbeat({
            client: relayClient,
            tabId: () => this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
            sessionId: () => this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
            lineCount: () => this.smartSSHLineCount(),
        })
        // R2 (UAT I1): one supervisor owns the repair. A failed beat (the relay restarted
        // and forgot this tab -> 404) or a failed inbox poll reconnects with backoff
        // 1s/2s/4s/8s (cap 15s), and the reconnect re-registers the tab AND re-pushes its
        // context, with no user action. Starting it here means the first connect is also
        // the first registration, so there is exactly one registration path at startup.
        this.smartsshRelaySupervisor = createRelaySupervisor({
            connect: async () => {
                // The real target: host, and the port/user that name it. A local shell registers
                // `local` with neither, which is what the allowlist expects of it.
                const reg = registrationFor(this.smartSSHTarget())
                await relayClient.registerTab({
                    tabId: this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
                    sessionId: this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
                    host: reg.host,
                    port: reg.port,
                    user: reg.user,
                })
                // The context goes back with the registration: a relay restart must not need
                // a new terminal, a keystroke, or an app restart to become readable again.
                await this.smartsshContextPusher?.flush()
                return true
            },
            probe: () => this.smartsshHeartbeat.tick(),
            onEvent: (event: any) => {
                if (event?.type === 'state') {
                    this.zone.run(() => this.syncSmartSSHConnection(event.state, event.cause))
                }
            },
        })
        this.smartsshRelaySupervisor.start()
        // The 24px status bar (card G, t_275502a5) names the relay this tab is ACTUALLY bound to.
        const actual = String(relayClient?.describe?.().baseUrl ?? '')
        if (actual.length > 0) {
            this.smartsshRelayUrl = actual
            try { (globalThis as any).__smartsshRelayUrl = actual } catch { /* locked-down global */ }
        }
    }

    /**
     * Build a brand-new client from the config the hub handed over, on the SAME tab, without a
     * restart: new bridge, new poll, re-registration and one context push (F1).
     */
    private attachSmartSSHRelayConnection (config: any): void {
        const client = createRelayClientFromConfig({
            configured: true,
            baseUrl: String(config?.baseUrl ?? ''),
            token: config?.token,
        })
        if (!client) {
            throw new Error('relay client refused the new connection')
        }
        this.smartsshRelayBridge = createRelayBridge({
            service: this.smartsshProposalService,
            client,
            config: { configured: true, cause: '' },
            proposalId: () => this.smartsshRelayContext.proposalId,
            tabId: () => this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
            sessionId: () => this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
            confirmCode: () => this.smartsshRelayConfirmCode,
        })
        this.smartsshRelayBridge.start()
        this.attachSmartSSHRelay(client)
    }

    /**
     * Stop every part of the current relay connection before another one exists (F1, requirement 1).
     * A pending proposal belongs to the old relay (requirement 4): it is dropped here, never carried
     * across, so an old proposal id cannot collide with the new relay's state.
     */
    protected detachSmartSSHRelay (): void {
        this.smartsshContextUnsubscribe?.()
        this.smartsshContextUnsubscribe = null
        this.smartsshContextPusher?.stop()
        this.smartsshContextPusher = null
        this.smartsshRelayWork?.stop()
        this.smartsshRelayWork = null
        this.smartsshRelaySupervisor?.stop()
        this.smartsshRelaySupervisor = null
        this.smartsshHeartbeat?.stop()
        this.smartsshHeartbeat = null
        try {
            this.smartsshProposalService?.dismiss()
        } catch { /* a bar that refuses to close is reported by its own model */ }
        this.smartsshRelayContext = { proposalId: '', tabId: '', sessionId: '' }
        this.smartsshProposalTarget = { tabId: '', sessionId: '' }
        this.smartsshRelayBridge?.stop()
        this.smartsshRelayBridge = null
    }

    /**
     * Prompt tracking is per connection: an arm state or a sample learned from the old relay must not
     * survive into the new one (F1, mutant 2). `smartsshFeedSinceSample` is cleared too, so the next
     * sample is taken from output the new relay actually caused.
     */
    protected resetSmartSSHPromptTracking (): void {
        this.smartsshFeedSinceSample = false
        this.smartsshProposalToken = ''
        this.smartsshProposalTokenTrusted = false
        try {
            this.smartsshProposalService?.setToken({ token: '', tokenTrusted: false })
        } catch { /* the service may already be stopped with the tab */ }
        this.syncSmartSSHChip()
    }

    /** One writer for the chip from the rewire session's verdict (never a literal). */
    private applySmartSSHConnectionChip (chip: any): void {
        const state = String(chip?.state ?? 'connecting')
        const relayUrl = String(chip?.relayUrl ?? '')
        if (relayUrl.length > 0) {
            this.smartsshRelayUrl = relayUrl
            try { (globalThis as any).__smartsshRelayUrl = relayUrl } catch { /* locked-down global */ }
        }
        this.smartsshConnection = state === 'online' ? 'online' : state === 'connecting' ? 'connecting' : 'offline'
        this.smartsshConnectionLabel = String(chip?.label ?? connectionChip({ state: 'connecting' }).label)
        try { (globalThis as any).__smartsshRelayState = state } catch { /* locked-down global */ }
    }

    /**
     * Subscribe the pusher to the terminal's own output stream — once per session.
     *
     * `session.output$` is what the terminal paints from, so the relay's picture of this tab cannot
     * drift behind the tab. The proposal service (`smartsshProposalService.subscribe`) is the wrong
     * source: it notifies only when a bar model changes, so a tab with no proposal would push
     * nothing, which is exactly the v1.0.255 regression (t_be4c2c0d).
     */
    private attachSmartSSHContextPush (): void {
        if (this.smartsshContextUnsubscribe || !this.smartsshContextPusher || !this.session) {
            return
        }
        try {
            this.smartsshContextUnsubscribe = attachContextPush({ output$: this.session.output$, pusher: this.smartsshContextPusher })
        } catch (error) {
            this.logger.warn('SmartSSH context push could not attach to the terminal output', error)
            this.smartsshContextUnsubscribe = null
        }
    }

    /**
     * One writer for the chip's three fields (armed attribute, trust attribute, text). The values
     * come from the service's own live pair — armed() and trust() — so the chip cannot claim a
     * trust level the app does not have. A pair trustChip() refuses fails closed to the off chip.
     */
    private syncSmartSSHChip (): void {
        let chip = trustChip({ armed: false })
        try {
            chip = trustChip({
                armed: this.smartsshProposalService?.armed() === true,
                trust: this.smartsshProposalService?.trust(),
            })
        } catch (error) {
            this.logger.warn('SmartSSH trust chip refused the live trust level', error)
        }
        this.smartsshArmed = chip.armedClass
        this.smartsshTrust = chip.trust
        this.smartsshTrustLabel = chip.label
        // The measurement sweep request belongs to startSmartSSHProposal(), not model updates.
    }

    /**
     * Answer one sweep-stop read (t_b10bd9b5). The service records the stop as this case's
     * evidence (and keeps a failed stop's reason); the reply tells the main process whether the
     * window really is that geometry yet, so it can retry instead of moving on.
     */
    private answerSmartSSHMeasurementRead (request: { requestId: string, caseId: string, attempt?: number }): void {
        const requestId = request?.requestId
        if (typeof requestId !== 'string') {
            return
        }
        let reply: any
        try {
            const service = this.smartsshProposalService
            if (!service || typeof service.measureNow !== 'function') {
                reply = {
                    requestId,
                    caseId: request.caseId,
                    measured: false,
                    note: 'the terminal tab has no measurement service yet, so no viewport was read',
                }
            } else {
                reply = { requestId, caseId: request.caseId, ...service.measureNow(request.caseId, { attempt: request.attempt }) }
            }
        } catch (error) {
            reply = {
                requestId,
                caseId: request.caseId,
                measured: false,
                note: `the renderer could not read ${request.caseId}: ${(error as any)?.message ?? String(error)}`,
            }
        }
        try {
            this.hostApp.sendMeasurementReading(reply)
        } catch (error) {
            this.logger.warn('SmartSSH measurement reading could not be sent back to the host', error)
        }
    }

    /** The injectable buffer reader: a live view over this tab's xterm buffer. */
    private smartSSHBuffer (): any {
        const xterm = (this.frontend as any)?.xterm
        if (!xterm) {
            return null
        }
        const active = () => xterm.buffer.active
        const tab = this
        return {
            get cols () { return xterm.cols },
            get rows () { return xterm.rows },
            get cursorX () { return active().cursorX },
            get cursorY () { return active().cursorY },
            get baseY () { return active().baseY },
            get viewportY () { return active().viewportY },
            get altScreen () { return active().type === 'alternate' },
            get selection () { return !!tab.frontend?.getSelection?.() },
            getLine: (y: number) => active().getLine(y),
        }
    }

    /** Read the terminal's current viewport for SMARTSSH_MEASURE=1. */
    private measureSmartSSHCase (_caseId: string): any {
        const xterm = (this.frontend as any)?.xterm
        const el: HTMLElement|undefined = this.content?.nativeElement
        if (!xterm || !el || typeof window === 'undefined') {
            // Say *why* there is no reading: an empty `{}` was indistinguishable from "the window
            // is at another case", which is how a missed sweep stop used to leave no evidence.
            return { measurementNote: 'the terminal frontend is not available, so no viewport was read' }
        }
        const rect = el.getBoundingClientRect()
        const { devicePixelRatio } = window
        if (!(rect.height > 0) || !(xterm.rows > 0) || !(xterm.cols > 0) ||
            !Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) {
            // The window was resized and the terminal has not been laid out yet: this is the state
            // that made a sweep stop look like "no measurement" instead of "read again in a frame".
            return {
                measurementNote: `the terminal has no layout yet (content rect ${Math.round(rect.width)}x${Math.round(rect.height)}px, ` +
                    `xterm ${xterm.cols}x${xterm.rows}, dpr ${devicePixelRatio})`,
            }
        }
        // `caseId` is only a label here: buildMeasurement() decides whether this real viewport IS
        // that case, and falls back to a declared CASE_SPEC value (with a note) when it is not.
        return {
            measuredViewport: {
                wCss: window.innerWidth,
                hCss: window.innerHeight,
                devicePixelRatio,
                rows: xterm.rows,
                cols: xterm.cols,
                cellHeightPx: rect.height / xterm.rows,
                heightPx: rect.height,
            },
        }
    }

    /**
     * The window the relay is told about: the newest `MAX_LINES` lines still in the buffer, up to
     * and including the row the cursor is on. Buffer line 1 is `fromLine`.
     *
     * It used to be one screenful (`xterm.rows`), which is a *constant*: a `line_count` taken from
     * it could never grow, so "the tab is alive" was unprovable and the operator's 34 never moved.
     * The relay keeps the last 200 lines anyway; sending the same window makes the counters describe
     * what was actually sent.
     */
    private smartSSHWindow (): {lines: string[], fromLine: number, toLine: number}|null {
        const xterm = (this.frontend as any)?.xterm
        if (!xterm) {
            return null
        }
        const active = xterm.buffer.active
        const buffered = Number.isSafeInteger(active.length) ? active.length : active.baseY + xterm.rows
        const lastRow = Math.max(0, Math.min(active.baseY + active.cursorY, buffered - 1))
        const firstRow = Math.max(0, lastRow - MAX_LINES + 1)
        const lines: string[] = []
        for (let row = firstRow; row <= lastRow; row++) {
            const line = active.getLine(row)
            lines.push(typeof line?.translateToString === 'function' ? line.translateToString(true) : '')
        }
        if (!lines.length) {
            return null
        }
        return { lines, fromLine: firstRow + 1, toLine: lastRow + 1 }
    }

    /** The tab's current line counter, for the heartbeat body (never written to the relay). */
    private smartSSHLineCount (): number {
        try {
            const win = this.smartSSHWindow()
            return win && Number.isSafeInteger(win.toLine) ? win.toLine : 0
        } catch {
            return 0
        }
    }

    /** One writer for the connection chip (offline red → online green), from the supervisor's state. */
    private syncSmartSSHConnection (state?: string, cause?: string): void {
        // The chip names the relay it is describing, so a rewired tab cannot show the old endpoint.
        const chip = connectionChip({
            state: state ?? 'connecting',
            cause: typeof cause === 'string' ? cause : '',
            relayUrl: this.smartsshRelayUrl,
        })
        this.smartsshConnection = chip.state
        this.smartsshConnectionLabel = chip.label
        try { (globalThis as any).__smartsshRelayState = chip.state } catch { /* locked-down global */ }
    }

    /**
     * The target this tab really is, from the profile it opened and (as a fallback) the live
     * session's profile. `smartssh/core/tabTarget.mjs` holds the rule: an SSH tab answers its real
     * host/port/user, a local shell answers `local`.
     */
    private smartSSHTarget (): { host: string, port: number|null, user: string|null } {
        return tabTarget({ profile: this.profile, session: this.session })
    }

    /** The host string the relay ledger and the push contract carry (never `local` for SSH). */
    private smartSSHHost (): string {
        return this.smartSSHTarget().host
    }

    /** What the operator saved in Settings → 允許的目標 (app config). */
    private smartSSHStoredAllowlist (): string {
        try {
            return readStoredAllowlist(this.config?.store)
        } catch {
            return ''
        }
    }

    /** The optional environment lock: a non-blank value wins over Settings and is read-only. */
    private smartSSHEnvAllowlist (): string {
        try {
            return ((globalThis as any).process?.env ?? {})[ALLOWLIST_ENV] ?? ''
        } catch {
            return ''
        }
    }

    /** The list in force, as the allowlist reads it (environment when set, else Settings). */
    private smartSSHAllowlist (): string {
        return resolveAllowlist({ config: this.config }).raw
    }

    /**
     * Show the refusal the operator would otherwise never see.
     *
     * `rejectionNotice()` decides whether this event deserves a notice (only allowlist refusals do)
     * and owns every sentence; this method only publishes it to the template.
     */
    private showSmartSSHRejection (event: any): void {
        let notice = null
        try {
            notice = rejectionNotice({
                reason: event?.reason,
                target: event?.target,
                message: event?.message,
                proposalId: event?.proposalId,
            })
        } catch (error) {
            this.logger.warn('SmartSSH rejection notice could not be built', error)
        }
        if (notice) {
            this.smartsshNotice = notice
        }
    }

    /** 「加入允許」: append this target to the saved list, save, and clear the notice. */
    async allowSmartSSHRejectedTarget (): Promise<void> {
        const notice = this.smartsshNotice
        if (!notice || !notice.canAdd) {
            return
        }
        // An environment variable is read-only by contract: say so instead of pretending to save.
        if (this.smartSSHEnvAllowlist().trim().length > 0) {
            this.smartsshNotice = lockedNotice(notice, { envName: ALLOWLIST_ENV })
            this.recordSmartSSHAction({ kind: 'allowlist.add', added: false, reason: 'env_locked', target: notice.line })
            return
        }
        try {
            const next = addTargetToText(this.smartSSHStoredAllowlist(), notice.targetValue ?? {
                host: notice.line,
            })
            // Same save contract as Settings: awaited, and proved by reading the serialised config
            // back — a one-click fix that only appears to save is the worst kind (R1).
            await persistAllowlist({ config: this.config, text: next })
            this.smartsshNotice = null
            this.recordSmartSSHAction({ kind: 'allowlist.add', added: true, target: notice.line })
        } catch (error) {
            this.logger.warn('SmartSSH allowlist could not be saved from the notice', error)
            this.smartsshNotice = { ...notice, detail: `儲存失敗：${(error as any)?.message ?? String(error)}` }
        }
    }

    /** 關閉 on the notice: the refusal already happened; this only clears the row. */
    dismissSmartSSHRejection (): void {
        this.smartsshNotice = null
    }

    /**
     * A saved allowlist applies to every running tab immediately (the reader is live). This
     * subscription exists for the visible half: re-register the tab's real target and drop a
     * rejection notice the save just made obsolete.
     */
    private attachSmartSSHAllowlistChanges (): void {
        if (this.smartsshAllowlistUnsubscribe) {
            return
        }
        try {
            this.smartsshAllowlistUnsubscribe = subscribeAllowlistChanged(() => {
                this.zone.run(() => {
                    const notice = this.smartsshNotice
                    if (notice?.canAdd) {
                        const list = this.smartSSHAllowlist()
                        if (list.length > 0 && checkTarget(list, this.smartSSHTarget()).allowed) {
                            this.smartsshNotice = null
                        }
                    }
                    // The relay ledger already holds this tab; re-registering refreshes the host the
                    // allowlist is compared against, with no restart (F1's rule, applied to policy).
                    const relay = (this.smartsshRelayBridge as any)?.client
                    if (relay && typeof relay.registerTab === 'function') {
                        const reg = registrationFor(this.smartSSHTarget())
                        // R2: a bare `registerTab()` promise left the failure to the zone — an
                        // allowlist save could print `Uncaught (in promise): [object Undefined]`
                        // when the relay refused the refresh. The refresh is optional, so its
                        // failure is reported here instead: the reader is live already, and the
                        // supervisor owns reconnecting.
                        runTask(relay.registerTab({
                            tabId: this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
                            sessionId: this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
                            host: reg.host,
                            port: reg.port,
                            user: reg.user,
                        }), error => {
                            this.logger.warn('SmartSSH allowlist refresh could not re-register the tab', error)
                            this.smartsshRelaySupervisor?.noteFailure(error)
                        })
                    }
                })
            })
        } catch (error) {
            this.logger.warn('SmartSSH allowlist change subscription failed', error)
        }
    }

    /**
     * The prompt sample, taken only right after a submitted line, from the cursor's own row, and only
     * ever the terminator (+ its trailing spaces). Text after the cursor means it is not a prompt.
     */
    private takeSmartSSHPromptSample (): string|null {
        if (!this.smartsshFeedSinceSample) {
            return null
        }
        const xterm = (this.frontend as any)?.xterm
        if (!xterm) {
            return null
        }
        const active = xterm.buffer.active
        const line = active.getLine(active.baseY + active.cursorY)
        if (!line) {
            return null
        }
        const cursorX = active.cursorX
        let prefix = ''
        let tail = ''
        for (let col = 0; col < xterm.cols; col++) {
            const cell: any = line.getCell(col)
            const chars = cell && typeof cell.getChars === 'function' ? cell.getChars() : ''
            if (col < cursorX) {
                prefix += chars
            } else {
                tail += chars
            }
        }
        const { token } = promptSample({
            prefix,
            tail,
            altScreen: active.type === 'alternate',
            selection: !!this.frontend?.getSelection?.(),
            scrolled: active.viewportY !== active.baseY,
        })
        if (!token) {
            return null
        }
        this.smartsshFeedSinceSample = false
        return token
    }

    /**
     * A proposal delivered by the relay: mount the bar through the app's own entry point.
     *
     * The answer is returned, not dropped: `{queued:false}` means this proposal was refused (it
     * already ran, or another bar is up), and relayWork reports it instead of pretending the bar took
     * it (t_e08d1bf0).
     */
    private onSmartSSHRelayProposal (item: any, from?: {tabId?: string, sessionId?: string}): any {
        // The relay told us which tab/session this proposal was pushed for. Keep it: a 批准 click is
        // only allowed to run a proposal addressed to this tab (barActions.targetAllowlist()).
        this.smartsshProposalTarget = {
            tabId: typeof from?.tabId === 'string' ? from.tabId : '',
            sessionId: typeof from?.sessionId === 'string' ? from.sessionId : '',
        }
        this.setSmartSSHRelayContext({
            proposalId: item?.proposal_id,
            tabId: this.smartsshRelayContext.tabId || this.smartsshRelayLocalId,
            sessionId: this.smartsshRelayContext.sessionId || this.smartsshRelayLocalId,
        })
        return this.proposeSmartSSHCommand(item.command, item.risk, item.why ?? '', item.confirm_expected, item?.proposal_id)
    }

    /**
     * (approve) from the bar — the ONLY path from 批准 to execution.
     *
     * It runs the shared implementation in smartssh/app/barActions.mjs, which refuses (with a
     * sentence the bar renders) when the session is unarmed or the proposal is not this tab's, and
     * otherwise calls proposalService.approve(), feeds the command to this tab's pty, and records
     * both the click and its outcome. Before this handler existed, `(approve)` had no binding at all
     * and pressing 批准 did nothing (t_d2f53aeb).
     */
    approveSmartSSH (): any {
        return this.smartsshProposalActions?.approve() ?? null
    }

    /** (reject) from the bar: proposalService.reject() -> relay POST /v1/proposal/<id>/reject. */
    rejectSmartSSH (): any {
        return this.smartsshProposalActions?.reject() ?? null
    }

    /**
     * (dismiss) from the bar — 收.
     *
     * t_e08d1bf0: this output had no listener in 1.0.251, so the bar could reach `exited` and never
     * be closed: the same proposal text stayed on screen and every later proposal was answered
     * `{queued:false, reason:'busy'}`. Clearing the bar is what lets the next proposal in.
     */
    dismissSmartSSH (): any {
        return this.smartsshProposalActions?.dismiss() ?? null
    }

    /** (askAgain) from the bar — 再問: same exit as 收, the bar only stops showing the proposal. */
    askAgainSmartSSH (): any {
        return this.smartsshProposalActions?.askAgain() ?? null
    }

    /** (ctrlC) from the bar — Ctrl+C 斷: interrupt the running command, then abort the bar. */
    ctrlCSmartSSH (): any {
        return this.smartsshProposalActions?.ctrlC() ?? null
    }

    /**
     * G7: Esc with the cursor in the terminal skips the pending proposal.
     *
     * The key arrives here (the terminal content is the focused element), not at the bar, which is
     * why the button's <kbd>Esc</kbd> used to be decoration. Esc is only consumed when the bar is
     * really offering 略過; any other Esc (vim's insert-mode exit, a shell prompt) is left alone —
     * `handle()` decides, and `smartssh/core/escapeSkip.mjs` is the test that pins the decision.
     */
    onSmartSSHKeydown (event: KeyboardEvent): void {
        if (!event || event.key !== 'Escape' || !this.smartsshProposal) {
            return
        }
        if (!this.smartsshEscapeSkip) {
            this.smartsshEscapeSkip = createEscapeSkip({
                getModel: () => this.smartsshProposal,
                // The same two paths the buttons call — never a second dispatch of its own.
                reject: () => this.rejectSmartSSH(),
                dismiss: () => this.dismissSmartSSH(),
                onEvent: (entry: any) => {
                    if (entry?.type === 'escape') {
                        this.logger.debug(`SmartSSH: Esc -> ${entry.action}`)
                    }
                },
            })
        }
        if (this.smartsshEscapeSkip.handle(event)) {
            event.preventDefault()
            event.stopPropagation()
        }
    }

    /** One record per 批准/唔好 click, capped, for the acceptance checklist. Never carries a token. */
    private recordSmartSSHAction (entry: any): void {
        this.smartsshActionLog.push(entry)
        if (this.smartsshActionLog.length > 50) {
            this.smartsshActionLog.shift()
        }
    }

    /** Called by the SmartSSH relay when a push supplies the learned prompt token. */
    setSmartSSHProposalToken (token: string, trusted = false): void {
        this.smartsshProposalToken = token
        this.smartsshProposalTokenTrusted = trusted
        this.smartsshProposalService?.setToken({ token, tokenTrusted: trusted })
        this.smartsshProposalService?.tick()
        // Arming can flip without the gate changing (untrusted -> trusted): the chip reads the
        // service directly instead of waiting for the next published model.
        this.syncSmartSSHChip()
    }

    /**
     * Called by the SmartSSH relay with a command that is ready to be offered on the bar.
     * `proposalId` is the relay's own id: the service uses it to guarantee one dispatch per proposal
     * (a re-delivery answers `already_dispatched` instead of mounting a second 批准).
     */
    proposeSmartSSHCommand (command: string, risk: 'read'|'write'|'danger' = 'write', why = '', confirmExpected?: string, proposalId?: string): any {
        if (!this.smartsshProposalService) {
            return { queued: false, reason: 'not-ready' }
        }
        return this.smartsshProposalService.propose({ command, risk, why, confirm_expected: confirmExpected, proposalId })
    }

    /**
     * Called by whatever receives relay pushes. The relay owns proposal_id/tab_id/session_id, so the
     * app never invents them: the bridge sends back exactly these values on dispatch.
     */
    setSmartSSHRelayContext (context: {proposalId?: string, tabId?: string, sessionId?: string}): void {
        this.smartsshRelayContext = { ...this.smartsshRelayContext, ...context }
        if (context.proposalId !== undefined) {
            this.smartsshRelayBridge?.setProposalId(context.proposalId)
        }
    }

    /** The danger code the user is about to submit; mirrored to the relay on dispatch. */
    noteSmartSSHRelayConfirmCode (code: string): void {
        this.smartsshRelayConfirmCode = code
        this.smartsshRelayBridge?.noteConfirmCode(code)
    }

    /** `online` when a relay client exists, `offline` otherwise. Never includes the token. */
    smartsshRelayStatus (): {status: string, cause?: string} {
        if (!this.smartsshRelayBridge) {
            return { status: 'offline', cause: 'token' }
        }
        return this.smartsshRelayBridge.summary()
    }

    protected stopSmartSSHProposal (): void {
        // Stop the push side first: after the relay client is gone a queued flush must not run.
        this.smartsshContextUnsubscribe?.()
        this.smartsshContextUnsubscribe = null
        this.smartsshContextPusher?.stop()
        this.smartsshContextPusher = null
        this.smartsshRelayWork?.stop()
        this.smartsshRelayWork = null
        // The allowlist change subscription belongs to this tab: a stopped tab must not re-register.
        this.smartsshAllowlistUnsubscribe?.()
        this.smartsshAllowlistUnsubscribe = null
        // F1: the tab also stops listening for 「儲存」 — a save must not resurrect a stopped tab.
        this.smartsshRewireSession?.unsubscribe?.()
        this.smartsshRewireSession = null
        // The repair loop outlives clients it can no longer reach, so it goes first.
        this.smartsshRelaySupervisor?.stop()
        this.smartsshRelaySupervisor = null
        this.smartsshHeartbeat?.stop()
        this.smartsshHeartbeat = null
        this.smartsshFeedSinceSample = false
        this.smartsshRelayBridge?.stop()
        this.smartsshRelayBridge = null
        this.smartsshProposalUnsubscribe?.()
        this.smartsshProposalUnsubscribe = null
        this.smartsshMeasurementReadUnsubscribe?.()
        this.smartsshMeasurementReadUnsubscribe = null
        this.smartsshProposalActions = null
        this.smartsshProposalTarget = { tabId: '', sessionId: '' }
        this.smartsshProposalService?.stop()
        this.smartsshProposalService = null
        this.smartsshProposal = null
        this.syncSmartSSHChip()
    }

    async buildContextMenu (): Promise<MenuItemOptions[]> {
        let items: MenuItemOptions[] = []
        for (const section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(this)))) {
            items = items.concat(section)
            items.push({ type: 'separator' })
        }
        items.splice(items.length - 1, 1)
        return items
    }

    /**
     * Feeds input into the active session
     */
    sendInput (data: string|Buffer): void {
        if (!(data instanceof Buffer)) {
            data = Buffer.from(data, 'utf-8')
        }
        // A submitted line is a feed: the settler must know, or a dispatched command would look
        // like it never started and a proposal could be offered while output is still coming.
        if (this.smartsshProposalService && (data.includes(0x0d) || data.includes(0x0a))) {
            this.smartsshProposalService.noteFeed()
            this.smartsshFeedSinceSample = true
        }
        this.session?.feedFromTerminal(data)
        if (this.config.store.terminal.scrollOnInput && !data.equals(OSC_FOCUS_IN) && !data.equals(OSC_FOCUS_OUT)) {
            this.frontend?.scrollToBottom()
        }
    }

    /**
     * Feeds input into the terminal frontend
     */
    async write (data: string): Promise<void> {
        this.frontendWriteLock = this.frontendWriteLock.then(() =>
            this.withSpinnerPaused(() => this.writeRaw(data)))
        await this.frontendWriteLock
    }

    protected async writeRaw (data: string): Promise<void> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }

        if (this.config.store.terminal.detectProgress) {
            const percentageMatch = /(^|[^\d])(\d+(\.\d+)?)%([^\d]|$)/.exec(data)
            if (!this.alternateScreenActive && percentageMatch) {
                const percentage = percentageMatch[3] ? parseFloat(percentageMatch[2]) : parseInt(percentageMatch[2])
                if (percentage > 0 && percentage <= 100) {
                    this.setProgress(percentage)
                }
            } else {
                this.setProgress(null)
            }
        }

        await this.frontend.write(data)
    }

    async paste (): Promise<void> {
        let data = this.platform.readClipboard()
        if (this.hostApp.platform === Platform.Windows) {
            data = data.replaceAll('\r\n', '\r')
        } else {
            data = data.replaceAll('\n', '\r')
        }

        if (this.config.store.terminal.replaceNewlinesWithSpacesOnPaste) {
            data = data.replace(/[\r\n]+/g, ' ')
        }

        if (this.config.store.terminal.trimWhitespaceOnPaste && data.indexOf('\n') === data.length - 1) {
            // Ends with a newline and has no other line breaks
            data = data.substring(0, data.length - 1)
        }

        if (!this.alternateScreenActive) {
            if ((data.includes('\r') || data.includes('\n')) && this.config.store.terminal.warnOnMultilinePaste) {
                const buttons = [
                    this.translate.instant('Paste'),
                    this.translate.instant('Cancel'),
                ]
                const result = (await this.platform.showMessageBox(
                    {
                        type: 'warning',
                        detail: data.slice(0, 1000),
                        message: this.translate.instant('Paste multiple lines?'),
                        buttons,
                        defaultId: 0,
                        cancelId: 1,
                    },
                )).response
                if (result === 1) {
                    return
                }
            } else {
                if (this.config.store.terminal.trimWhitespaceOnPaste) {
                    data = data.trimEnd()
                    if (!data.includes('\r')) {
                        data = data.trimStart()
                    }
                }
            }
        }

        if (this.config.store.terminal.bracketedPaste && this.frontend?.supportsBracketedPaste()) {
            data = `\x1b[200~${data}\x1b[201~`
        }
        this.sendInput(data)
    }

    /**
     * Applies the user settings to the terminal
     */
    configure (): void {
        this.frontend?.configure(this.profile)

        this.backgroundColor = getTerminalBackgroundColor(this.config, this.themes, this.profile.terminalColorScheme)
    }

    zoomIn (): void {
        this.zoom++
        this.frontend?.setZoom(this.zoom)
    }

    zoomOut (): void {
        this.zoom--
        this.frontend?.setZoom(this.zoom)
    }

    resetZoom (): void {
        this.zoom = 0
        this.frontend?.setZoom(this.zoom)
    }

    async copyCurrentPath (): Promise<void> {
        let cwd: string|null = null
        if (this.session?.supportsWorkingDirectory()) {
            cwd = await this.session.getWorkingDirectory()
        }
        if (cwd) {
            this.platform.setClipboard({ text: cwd })
            this.notifications.notice(this.translate.instant('Copied'))
        } else {
            this.notifications.error(this.translate.instant('Shell does not support current path detection'))
        }
    }

    /** @hidden */
    ngOnDestroy (): void {
        super.ngOnDestroy()
        this.stopSmartSSHProposal()
        this.stopSpinner()
    }

    async destroy (): Promise<void> {
        // Stop the proposal service while the frontend still exists: its last flush must be able to
        // read a live xterm. Destroying the frontend first (the old order) handed the flush a dead
        // component, so every case fell back to declared CASE_SPEC geometry.
        this.stopSmartSSHProposal()
        this.frontend?.detach(this.content.nativeElement)
        this.frontend?.destroy()
        this.frontend = undefined
        this.content.nativeElement.remove()
        this.detachTermContainerHandlers()
        this.config.enabledServices(this.decorators).forEach(decorator => {
            try {
                decorator.detach(this)
            } catch (e) {
                this.logger.warn('Decorator attach() throws', e)
            }
        })
        this.output.complete()
        this.binaryOutput.complete()
        this.frontendReady.complete()

        super.destroy()
        if (this.session?.open) {
            await this.session.destroy()
        }
    }

    protected detachTermContainerHandlers (): void {
        this.termContainerSubscriptions.cancelAll()
    }

    private rightMouseDownTime = 0

    protected async handleRightMouseDown (event: MouseEvent): Promise<void> {
        event.preventDefault()
        event.stopPropagation()
        this.rightMouseDownTime = Date.now()
        if (this.config.store.terminal.rightClick === 'menu') {
            this.platform.popupContextMenu(await this.buildContextMenu(), event)
        }
    }

    protected async handleRightMouseUp (event: MouseEvent): Promise<void> {
        event.preventDefault()
        event.stopPropagation()
        if (this.config.store.terminal.rightClick === 'paste'
            || this.config.store.terminal.rightClick === 'clipboard') {
            const duration = Date.now() - this.rightMouseDownTime
            if (duration < 250) {
                if (this.config.store.terminal.rightClick === 'paste') {
                    this.paste()
                } else if (this.config.store.terminal.rightClick === 'clipboard') {
                    if (this.frontend?.getSelection()) {
                        this.frontend.copySelection()
                        this.frontend.clearSelection()
                    } else {
                        this.paste()
                    }
                }
            } else {
                this.platform.popupContextMenu(await this.buildContextMenu(), event)
            }
        }
    }

    protected attachTermContainerHandlers (): void {
        this.detachTermContainerHandlers()

        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }

        const maybeConfigure = () => {
            if (this.hasFocus) {
                setTimeout(() => this.configure(), 250)
            }
        }

        this.termContainerSubscriptions.subscribe(this.frontend.title$, title => this.zone.run(() => {
            if (!this.disableDynamicTitle) {
                this.setTitle(title)
            }
        }))

        this.termContainerSubscriptions.subscribe(this.focused$, () => this.frontend && (this.frontend.enableResizing = true))
        this.termContainerSubscriptions.subscribe(this.blurred$, () => this.frontend && (this.frontend.enableResizing = false))

        this.termContainerSubscriptions.subscribe(this.frontend.mouseEvent$, event => {
            if (event.type === 'mousedown') {
                if (event.which === 1) {
                    this.multifocus.cancel()
                }
                if (event.which === 2) {
                    if (this.config.store.terminal.pasteOnMiddleClick) {
                        this.paste()
                    }
                    event.preventDefault()
                    event.stopPropagation()
                    return
                }
                if (event.which === 3 || event.which === 1 && event.ctrlKey) {
                    this.handleRightMouseDown(event)
                    return
                }
            }
            if (event.type === 'mouseup') {
                if (event.which === 3 || event.which === 1 && event.ctrlKey) {
                    this.handleRightMouseUp(event)
                    return
                }
            }
            if (event.type === 'mousewheel') {
                let wheelDeltaY = 0

                if ('wheelDeltaY' in event) {
                    wheelDeltaY = (event as unknown as WheelEvent)['wheelDeltaY']
                } else {
                    wheelDeltaY = (event as unknown as WheelEvent).deltaY
                }

                if (event.altKey) {
                    event.preventDefault()
                    const delta = Math.round(wheelDeltaY / 50)
                    this.sendInput((delta > 0 ? '\u001bOA' : '\u001bOB').repeat(Math.abs(delta)))
                }
            }
        })

        this.termContainerSubscriptions.subscribe(this.frontend.input$, data => {
            this.sendInput(data)
        })

        this.termContainerSubscriptions.subscribe(this.frontend.resize$.pipe(auditTime(100)), ({ columns, rows }) => {
            this.logger.debug(`Resizing to ${columns}x${rows}`)
            this.size = { columns, rows }
            this.zone.run(() => {
                if (this.session?.open) {
                    this.session.resize(columns, rows)
                }
            })
        })

        this.termContainerSubscriptions.subscribe(this.platform.displayMetricsChanged$, maybeConfigure)
        this.termContainerSubscriptions.subscribe(this.hostWindow.windowMoved$, maybeConfigure)
    }

    setSession (session: BaseSession|null, destroyOnSessionClose = false): void {
        if (session) {
            if (this.session) {
                this.setSession(null)
            }
            this.detachSessionHandlers()
            this.session = session
            this.attachSessionHandlers(destroyOnSessionClose)
        } else {
            this.detachSessionHandlers()
            this.session = null
        }
        this.sessionChanged.next(session)
    }

    showToolbar (): void {
        this.revealToolbar = true
        this.toolbarRevealTimeout.clear()
    }

    hideToolbar (): void {
        this.toolbarRevealTimeout.set()
    }

    togglePinToolbar (): void {
        this.pinToolbar = !this.pinToolbar
        window.localStorage.pinTerminalToolbar = this.pinToolbar
    }

    @HostBinding('class.with-title-inset') get hasTitleInset (): boolean {
        return this.hostApp.platform === Platform.macOS && this.config.store.appearance.tabsLocation !== 'top' && this.config.store.appearance.frame === 'thin'
    }

    protected attachSessionHandler <T> (observable: Observable<T>, handler: (v: T) => void): void {
        this.sessionHandlers.subscribe(observable, handler)
    }

    protected attachSessionHandlers (destroyOnSessionClose = false): void {
        if (!this.session) {
            throw new Error('Session not set')
        }

        // The relay must see this tab's output as it happens; the pusher throttles and coalesces.
        this.attachSmartSSHContextPush()

        // this.session.output$.bufferTime(10).subscribe((datas) => {
        this.attachSessionHandler(this.session.output$, data => {
            if (this.enablePassthrough) {
                this.output.next(data)
                this.write(data)
            }
        })

        this.attachSessionHandler(this.session.binaryOutput$, data => {
            if (this.enablePassthrough) {
                this.binaryOutput.next(data)
            }
        })

        this.attachSessionHandler(this.session.closed$, () => {
            this.onSessionClosed(destroyOnSessionClose)
        })

        this.attachSessionHandler(this.session.destroyed$, () => {
            this.onSessionDestroyed()
        })

        this.attachSessionHandler(this.session.oscProcessor.copyRequested$, content => {
            this.platform.setClipboard({ text: content })
            this.notifications.notice(this.translate.instant('Copied'))
        })
    }

    /**
     * Method called when session is closed.
     */
    protected onSessionClosed (destroyOnSessionClose = false): void {
        // Pinning only guards against manual close (see AppService.closeTab);
        // a shell exiting closes the tab normally per behaviorOnSessionEnd.
        if (destroyOnSessionClose || this.shouldTabBeDestroyedOnSessionClose()) {
            this.destroy()
        }
    }

    /**
     * Return true if tab should be destroyed on session closed.
     */
    protected shouldTabBeDestroyedOnSessionClose (): boolean {
        const behavior = this.profile.behaviorOnSessionEnd
        return behavior === 'close' || behavior === 'auto' && this.isSessionExplicitlyTerminated()
    }

    /**
     * Method called when session is destroyed. Set the session to null
     */
    protected onSessionDestroyed (): void {
        this.setSession(null)
    }

    protected detachSessionHandlers (): void {
        this.smartsshContextUnsubscribe?.()
        this.smartsshContextUnsubscribe = null
        this.sessionHandlers.cancelAll()
    }

    protected startSpinner (text?: string): void {
        if (this.spinnerActive || this.spinnerPaused) {
            return
        }
        if (text) {
            this.spinner.text = text
        }
        this.spinner.setSpinnerString(6)
        this.spinnerActive = true
        this.zone.runOutsideAngular(() => {
            this.spinner.start()
        })
    }

    protected stopSpinner (): void {
        if (!this.spinnerActive) {
            return
        }
        this.spinner.stop(true)
        this.spinnerActive = false
    }

    protected async withSpinnerPaused (work: () => any): Promise<void> {
        this.spinnerPaused = true
        if (this.spinnerActive) {
            this.spinner.stop(true)
        }
        try {
            await work()
        } finally {
            this.spinnerPaused = false
            if (this.spinnerActive) {
                this.zone.runOutsideAngular(() => {
                    this.spinner.start()
                })
            }
        }
    }

    protected forEachFocusedTerminalPane (cb: (tab: BaseTerminalTabComponent<any>) => void): void {
        if (this.parent && this.parent instanceof SplitTabComponent && this.parent._allFocusMode) {
            for (const tab of this.parent.getAllTabs()) {
                if (tab instanceof BaseTerminalTabComponent) {
                    cb(tab)
                }
            }
        } else {
            cb(this)
        }
    }

    /**
     * Return true if the user explicitly exit the session
     */
    protected isSessionExplicitlyTerminated (): boolean {
        return false
    }
}
