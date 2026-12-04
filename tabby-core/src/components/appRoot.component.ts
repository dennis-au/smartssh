/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, Input, HostListener, HostBinding, ViewChildren, ViewChild } from '@angular/core'
import { trigger, style, animate, transition, state } from '@angular/animations'
import { NgbDropdown, NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { CdkDragDrop } from '@angular/cdk/drag-drop'

import { HostAppService, Platform } from '../api/hostApp'
import { HotkeysService } from '../services/hotkeys.service'
import { Logger, LogService } from '../services/log.service'
import { ConfigService } from '../services/config.service'
import { ThemesService } from '../services/themes.service'
import { UpdaterService } from '../services/updater.service'
import { CommandService } from '../services/commands.service'

import { BaseTabComponent } from './baseTab.component'
import { SafeModeModalComponent } from './safeModeModal.component'
import { TabBodyComponent } from './tabBody.component'
import { SplitTabComponent } from './splitTab.component'
import { AppService, Command, CommandLocation, FileTransfer, HostWindowService, PlatformService } from '../api'
import { dblclickAction } from '../../../smartssh/core/titlebarDblclick.mjs'
import {
    SIDEBAR_DEFAULT,
    sidebarWidth as computeSidebarWidth,
    resizeSidebarWidth,
    toggleSidebarCollapsed,
    filterSessions,
    groupSessions,
    splitPlan,
    statusModel,
    sessionEndpoint,
    LOCAL_HOST,
} from '../../../smartssh/core/workspaceLayout.mjs'
import { getProposalHistory } from '../../../smartssh/app/proposalService.mjs'

/** One row of the workspace sidebar: an open tab seen as a session. */
interface SidebarSession {
    id: string
    name: string
    host: string
    folder: string
    active: boolean
    tab: BaseTabComponent
}

function makeTabAnimation (dimension: string, size: number) {
    return [
        state('in', style({
            'flex-basis': '{{size}}',
            [dimension]: '{{size}}',
        }), {
            params: { size: `${size}px` },
        }),
        transition(':enter', [
            style({
                'flex-basis': '1px',
                [dimension]: '1px',
            }),
            animate('250ms ease-out', style({
                'flex-basis': '{{size}}',
                [dimension]: '{{size}}',
            })),
        ]),
        transition(':leave', [
            style({
                'flex-basis': 'auto',
                'padding-left': '*',
                'padding-right': '*',
                [dimension]: '*',
            }),
            animate('250ms ease-in-out', style({
                'padding-left': 0,
                'padding-right': 0,
                [dimension]: '0',
            })),
        ]),
    ]
}

/** @hidden */
@Component({
    selector: 'app-root',
    templateUrl: './appRoot.component.pug',
    styleUrls: ['./appRoot.component.scss'],
    animations: [
        trigger('animateTab', makeTabAnimation('width', 200)),
    ],
})
export class AppRootComponent {
    Platform = Platform
    @Input() ready = false
    @Input() leftToolbarButtons: Command[]
    @Input() rightToolbarButtons: Command[]
    @HostBinding('class.platform-win32') platformClassWindows = process.platform === 'win32'
    @HostBinding('class.platform-darwin') platformClassMacOS = process.platform === 'darwin'
    @HostBinding('class.platform-linux') platformClassLinux = process.platform === 'linux'
    @HostBinding('class.no-tabs') noTabs = true
    @ViewChildren(TabBodyComponent) tabBodies: TabBodyComponent[]
    @ViewChild('activeTransfersDropdown') activeTransfersDropdown: NgbDropdown
    unsortedTabs: BaseTabComponent[] = []
    updatesAvailable = false
    activeTransfers: FileTransfer[] = []
    private logger: Logger

    /* ---------------------------------------------------------------- workspace (t_275502a5) */
    /** Ctrl+B collapses to 0; the drag rewrites `sideWidth` inside 200–400. */
    sidebarCollapsed = false
    sideWidth = SIDEBAR_DEFAULT
    sidebarQuery = ''
    ftpCollapsed = false
    historyOpen = false
    proposalHistory: any[] = []
    private collapsedFolders = new Set<string>()
    private sidebarResizeCleanup: (() => void) | null = null
    private appVersion = ''
    private historyTimer: any = null

    constructor (
        private hotkeys: HotkeysService,
        private commands: CommandService,
        public updater: UpdaterService,
        public hostWindow: HostWindowService,
        public hostApp: HostAppService,
        public config: ConfigService,
        public app: AppService,
        platform: PlatformService,
        log: LogService,
        ngbModal: NgbModal,
        _themes: ThemesService,
    ) {
        // document.querySelector('app-root')?.remove()
        this.logger = log.create('main')
        this.appVersion = platform.getAppVersion()
        this.logger.info('v', this.appVersion)

        this.hotkeys.hotkey$.subscribe((hotkey: string) => {
            // Ctrl+B works with or without a tab open: the sidebar is part of the chrome.
            if (hotkey === 'toggle-sidebar') {
                this.toggleSidebar()
                return
            }
            // Card D / shortcuts: opening a tab does not need an active tab, so it is handled before
            // the `activeTab` guard (a first launch has no tab and Ctrl+Shift+T must still work).
            if (hotkey === 'new-tab') {
                this.newConnection()
                return
            }
            if (hotkey.startsWith('tab-')) {
                const index = parseInt(hotkey.split('-')[1])
                if (index <= this.app.tabs.length) {
                    this.app.selectTab(this.app.tabs[index - 1])
                }
            }
            if (this.app.activeTab) {
                if (hotkey === 'close-tab') {
                    this.app.closeTab(this.app.activeTab, true)
                }
                if (hotkey === 'toggle-last-tab') {
                    this.app.toggleLastTab()
                }
                if (hotkey === 'next-tab') {
                    this.app.nextTab()
                }
                if (hotkey === 'previous-tab') {
                    this.app.previousTab()
                }
                if (hotkey === 'next-mru-tab') {
                    this.app.nextMRUTab()
                }
                if (hotkey === 'previous-mru-tab') {
                    this.app.previousMRUTab()
                }
                if (hotkey === 'move-tab-left') {
                    this.app.moveSelectedTabLeft()
                }
                if (hotkey === 'move-tab-right') {
                    this.app.moveSelectedTabRight()
                }
                if (hotkey === 'duplicate-tab') {
                    this.app.duplicateTab(this.app.activeTab)
                }
                if (hotkey === 'pin-tab') {
                    this.app.toggleTabPinned(this.app.activeTab)
                }
                if (hotkey === 'restart-tab') {
                    this.app.restartTab(this.app.activeTab)
                }
                if (hotkey === 'explode-tab' && this.app.activeTab instanceof SplitTabComponent) {
                    this.app.explodeTab(this.app.activeTab)
                }
                if (hotkey === 'combine-tabs' && this.app.activeTab instanceof SplitTabComponent) {
                    this.app.combineTabsInto(this.app.activeTab)
                }
                // Ctrl+Shift+D: split the focused pane to the right.
                if (hotkey === 'split-tab' && this.app.activeTab instanceof SplitTabComponent) {
                    this.applySplit('v2')
                }
            }
            if (hotkey === 'reopen-tab') {
                this.app.reopenLastTab()
            }
            if (hotkey === 'toggle-fullscreen') {
                hostWindow.toggleFullscreen()
            }
        })

        // Commit any in-progress MRU traversal when the user releases a modifier key.
        // This mirrors the way Alt+Tab works in desktop window managers: you cycle while
        // holding the modifier and the selection is confirmed when you let go.
        this.hotkeys.keyEvent$.subscribe(event => {
            // keyEvent$ also carries wheel and mouse events
            if (!(event instanceof KeyboardEvent) || event.type !== 'keyup') {
                return
            }
            if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) {
                this.app.commitMRUTraversal()
            }
        })

        this.hostWindow.windowCloseRequest$.subscribe(async () => {
            this.app.closeWindow()
        })

        if (window['safeModeReason']) {
            ngbModal.open(SafeModeModalComponent)
        }

        this.app.tabOpened$.subscribe(tab => {
            this.unsortedTabs.push(tab)
            this.noTabs = false
            this.app.emitTabDragEnded()
        })

        this.app.tabRemoved$.subscribe(tab => {
            for (const tabBody of this.tabBodies) {
                if (tabBody.tab === tab) {
                    tabBody.detach()
                }
            }
            this.unsortedTabs = this.unsortedTabs.filter(x => x !== tab)
            this.noTabs = app.tabs.length === 0
            this.app.emitTabDragEnded()
        })

        platform.fileTransferStarted$.subscribe(transfer => {
            this.activeTransfers.push(transfer)
            this.activeTransfersDropdown.open()
        })

        config.ready$.toPromise().then(async () => {
            this.leftToolbarButtons = await this.getToolbarButtons(false)
            this.rightToolbarButtons = await this.getToolbarButtons(true)

            setInterval(() => {
                if (this.config.store.enableAutomaticUpdates) {
                    // R2: this promise used to have no rejection handler. A failed update check
                    // (a 404 for `latest.yml` is the normal answer for a fork) reached the Angular
                    // zone as `Uncaught (in promise)` — the check is optional, so its failure is
                    // logged here and nowhere else.
                    this.updater.check().then(available => {
                        this.updatesAvailable = available
                    }, error => {
                        this.logger.warn('automatic update check failed', error)
                    })
                }
            }, 3600 * 12 * 1000)
        }, error => {
            this.logger.warn('toolbar buttons could not be loaded', error)
        })
    }

    async ngOnInit () {
        this.config.ready$.toPromise().then(() => {
            this.ready = true
            this.app.emitReady()
        })

        // While the window is being dragged, suppress the split-pane layout
        // transition (see splitTab.component.scss). Animating pane geometry on
        // every resize frame triggers a full-layer repaint that flickers the
        // terminal; the transition is only wanted for split/close/maximize.
        let resizeEndTimeout: any = null
        window.addEventListener('resize', () => {
            document.body.classList.add('resizing')
            if (resizeEndTimeout) {
                clearTimeout(resizeEndTimeout)
            }
            resizeEndTimeout = setTimeout(() => {
                document.body.classList.remove('resizing')
            }, 200)
        })
    }

    @HostListener('dragover')
    onDragOver () {
        return false
    }

    @HostListener('drop')
    onDrop () {
        return false
    }

    hasVerticalTabs () {
        return this.config.store.appearance.tabsLocation === 'left' || this.config.store.appearance.tabsLocation === 'right'
    }

    get targetTabSize (): any {
        if (this.hasVerticalTabs()) {
            return '*'
        }
        return this.config.store.appearance.flexTabs ? '*' : '200px'
    }

    onTabsReordered (event: CdkDragDrop<BaseTabComponent[]>) {
        const tab: BaseTabComponent = event.item.data
        if (!this.app.tabs.includes(tab)) {
            if (tab.parent instanceof SplitTabComponent) {
                tab.parent.removeTab(tab)
                this.app.wrapAndAddTab(tab)
            }
        }
        this.app.moveTabToIndex(tab, event.currentIndex)
    }

    onTransfersChange () {
        if (this.activeTransfers.length === 0) {
            this.activeTransfersDropdown.close()
        }
    }

    @HostBinding('class.vibrant') get isVibrant () {
        return this.config.store?.appearance.vibrancy
    }

    private async getToolbarButtons (aboveZero: boolean): Promise<Command[]> {
        return (await this.commands.getCommands({ tab: this.app.activeTab ?? undefined }))
            .filter(x => x.locations?.includes(aboveZero ? CommandLocation.RightToolbar : CommandLocation.LeftToolbar))
    }

    toggleMaximize (): void {
        this.hostWindow.toggleMaximize()
    }

    /** Where the current title-strip press started, so a drag can be told from a click. */
    private titlebarPressAt: { x: number, y: number } | null = null

    onTitleBarPointerDown (event: MouseEvent): void {
        this.titlebarPressAt = { x: event?.clientX ?? 0, y: event?.clientY ?? 0 }
    }

    /**
     * B5: the title strip's double click. The strip is a `-webkit-app-region: drag`, so on Windows
     * the OS consumes the click and the main process answers it (app/lib/window.ts, WM_NCLBUTTONDBLCLK).
     * This handler is the path for the strips that are *not* drag regions (the tab bar) and for
     * platforms that deliver the event here; it goes through the same decision so a double click
     * that ends a drag, or lands on a window button, never resizes the window.
     */
    onTitleBarDblclick (event: MouseEvent): void {
        const target = event?.target as (HTMLElement | null)
        const onControl = !!target?.closest?.('window-controls, button, a, input, select')
        const start = this.titlebarPressAt
        this.titlebarPressAt = null
        const dragging = !!start && !!event &&
            (Math.abs((event.clientX ?? 0) - start.x) > 4 || Math.abs((event.clientY ?? 0) - start.y) > 4)
        const action = dblclickAction({
            surface: 'titlebar',
            dragging,
            onControl,
            maximized: this.hostWindow.isMaximized(),
        })
        if (action) {
            this.toggleMaximize()
        }
    }

    /**
     * SmartSSH draws its own 32px title bar on every platform except macOS (which keeps its traffic
     * lights) — the window is frameless, so without this element there is nothing to drag and no
     * minimise/maximise/close. `frame: native` is the one setting that keeps the OS chrome.
     */
    protected isTitleBarNeeded (): boolean {
        return this.config.store.appearance.frame !== 'native'
    }

    /* ================================================================ workspace (card t_275502a5) */

    /** Rendered sidebar width: 0 when collapsed, otherwise the clamped drag value. */
    get sidebarWidth (): number {
        return computeSidebarWidth({ width: this.sideWidth, collapsed: this.sidebarCollapsed })
    }

    /**
     * The sidebar's session tree. A session is an open tab: the name is what the operator sees on the
     * tab, the secondary line is the SSH host (or 本機 for a local shell), and the folder separates
     * the two so a search cannot hide a whole class of connection.
     */
    get sessions (): SidebarSession[] {
        const active = this.app.activeTab
        return this.app.tabs.map(tab => {
            const anyTab: any = tab
            // A tab is always wrapped in a SplitTabComponent, so the profile with the host lives on
            // a child: sessionEndpoint() walks the split tree instead of reading the wrapper.
            const host = sessionEndpoint(anyTab).host
            return {
                id: anyTab?.id ?? anyTab?.title ?? '',
                name: tab.customTitle || tab.title || 'terminal',
                host,
                folder: host === LOCAL_HOST ? LOCAL_HOST : 'SSH',
                active: tab === active,
                tab,
            }
        })
    }

    /** Search + folder grouping run on the pure module so the tree and its test agree. */
    get sessionGroups (): Array<{ folder: string, children: SidebarSession[] }> {
        return groupSessions(filterSessions(this.sessions, this.sidebarQuery)) as any
    }

    /** The SSH/SFTP panel exists only once a remote session does (card C). */
    get ftpVisible (): boolean {
        return this.sessions.some(session => session.host !== LOCAL_HOST)
    }

    get ftpPath (): string {
        const remote = this.sessions.find(session => session.host !== LOCAL_HOST)
        return remote ? `${remote.host}:~` : ''
    }

    /** The 24px status bar, one model for left/middle/right. */
    get status (): any {
        const anyTab: any = this.app.activeTab
        const endpoint = sessionEndpoint(anyTab)
        const relayUrl = String((globalThis as any).__smartsshRelayUrl ?? '')
        return statusModel({
            user: endpoint.user || 'local',
            host: endpoint.host,
            latencyMs: (globalThis as any).__smartsshRelayLatencyMs ?? null,
            relayUrl,
            // F1: the tab/hub publishes the live rewire state, so the status bar can say
            // 「（重連中）」 instead of showing a URL the window is no longer using.
            relayState: String((globalThis as any).__smartsshRelayState ?? ''),
            version: this.appVersion,
            armed: anyTab?.smartsshArmed === true,
        })
    }

    onSidebarQuery (query: string): void {
        this.sidebarQuery = query ?? ''
    }

    toggleSidebar (): void {
        this.sidebarCollapsed = toggleSidebarCollapsed(this.sidebarCollapsed)
    }

    toggleFolder (folder: string): void {
        if (this.collapsedFolders.has(folder)) {
            this.collapsedFolders.delete(folder)
        } else {
            this.collapsedFolders.add(folder)
        }
    }

    isFolderCollapsed (folder: string): boolean {
        return this.collapsedFolders.has(folder)
    }

    selectSession (session: SidebarSession): void {
        this.app.selectTab(session.tab)
    }

    toggleFtp (): void {
        this.ftpCollapsed = !this.ftpCollapsed
    }

    /**
     * Drag the sidebar between 200 and 400px. The listeners live on `window` (a fast drag leaves the
     * 4px handle immediately) and are removed on mouseup so they cannot accumulate.
     */
    startSidebarResize (event: MouseEvent): void {
        event.preventDefault()
        const startX = event.clientX
        const startWidth = this.sideWidth
        this.sidebarResizeCleanup?.()
        const move = (moveEvent: MouseEvent): void => {
            this.sideWidth = resizeSidebarWidth(startWidth, moveEvent.clientX - startX)
        }
        const up = (): void => {
            window.removeEventListener('mousemove', move)
            window.removeEventListener('mouseup', up)
            this.sidebarResizeCleanup = null
        }
        window.addEventListener('mousemove', move)
        window.addEventListener('mouseup', up)
        this.sidebarResizeCleanup = up
    }

    toggleHistory (): void {
        this.historyOpen = !this.historyOpen
        if (this.historyOpen) {
            this.refreshProposalHistory()
            // The drawer stays live while open: a proposal that finishes updates its row.
            if (!this.historyTimer) {
                this.historyTimer = setInterval(() => this.refreshProposalHistory(), 1000)
            }
        } else if (this.historyTimer) {
            clearInterval(this.historyTimer)
            this.historyTimer = null
        }
    }

    /** Newest first, read from the service's ring (the ring itself is append order). */
    refreshProposalHistory (): void {
        try {
            this.proposalHistory = getProposalHistory().slice().reverse()
        } catch {
            this.proposalHistory = []
        }
    }

    /* ================================================================ tab bar + panes (cards D, E) */

    /**
     * ＋ 新連線 / Ctrl+Shift+T. The profile selector is the same command the Profiles button runs, so a
     * new tab has one path whether the operator uses the mouse or the key. Failures are logged rather
     * than thrown: a missing command must not take the tab strip down with it.
     */
    async newConnection (): Promise<void> {
        try {
            const commands = await this.commands.getCommands({ tab: this.app.activeTab ?? undefined })
            const command = commands.find(x => x.id === 'core:profile-selector')
            await command?.run?.()
        } catch (error) {
            this.logger.warn('newConnection failed', error)
        }
    }

    /** ⚙ 設定: ask whichever plugin owns Preferences to open it (tabby-settings). */
    openSettings (): void {
        try {
            this.hostApp.requestSettingsUI()
        } catch (error) {
            this.logger.warn('openSettings failed', error)
        }
    }

    /**
     * True only when the active tab really has more than one pane: the 1px accent frame around the
     * focused pane must not outline a single-pane terminal (card E).
     */
    activeTabIsSplit (): boolean {
        const active = this.app.activeTab
        return active instanceof SplitTabComponent && active.getAllTabs().length > 1
    }

    /** Ctrl+Shift+D: split the focused pane to the right (the 2-vertical layout). */
    async splitActiveTab (): Promise<void> {
        await this.applySplit('v2')
    }

    /**
     * ⿴ 分割 — 2 橫 / 2 直 / 4 格. The plan comes from `splitPlan()` in
     * smartssh/core/workspaceLayout.mjs, so the template cannot invent a fourth layout and a 4-pane
     * grid is literally "split right, then split each pane down". Each step re-reads the focused tab,
     * because `splitTab()` moves focus.
     */
    async applySplit (kind: string): Promise<void> {
        const active = this.app.activeTab
        if (!(active instanceof SplitTabComponent)) {
            return
        }
        let plan: { panes: number, steps: Array<{ direction: string, on: string }> }
        try {
            plan = splitPlan(kind)
        } catch (error) {
            this.logger.warn('unknown split layout', error)
            return
        }
        try {
            for (const step of plan.steps) {
                if (step.on === 'active') {
                    const target = active.getFocusedTab()
                    if (!target) {
                        return
                    }
                    await active.splitTab(target, step.direction as any)
                } else {
                    // 'each': the panes that exist when the step starts, so grid4 becomes 2×2.
                    for (const tab of active.getAllTabs().slice()) {
                        await active.splitTab(tab, step.direction as any)
                    }
                }
            }
        } catch (error) {
            this.logger.warn('applySplit failed', error)
        }
    }
}
