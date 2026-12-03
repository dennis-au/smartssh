/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, Input, Optional, Inject, HostBinding, HostListener, NgZone } from '@angular/core'
import { auditTime } from 'rxjs'
import { TabContextMenuItemProvider } from '../api/tabContextMenuProvider'
import { BaseTabComponent } from './baseTab.component'
import { SplitTabComponent } from './splitTab.component'
import { HotkeysService } from '../services/hotkeys.service'
import { AppService } from '../services/app.service'
import { HostAppService, Platform } from '../api/hostApp'
import { ConfigService } from '../services/config.service'
import { BaseComponent } from './base.component'
import { MenuItemOptions } from '../api/menu'
import { PlatformService } from '../api/platform'
import { ACTIVITY_DOT_TTL_MS, TAB_MENU_LABELS, tabCloseTargets, resolveSessionTab } from '../../../smartssh/core/workspaceLayout.mjs'

/** @hidden */
@Component({
    selector: 'tab-header',
    templateUrl: './tabHeader.component.pug',
    styleUrls: ['./tabHeader.component.scss'],
})
export class TabHeaderComponent extends BaseComponent {
    @Input() index: number
    @Input() @HostBinding('class.active') active: boolean
    @Input() tab: BaseTabComponent
    @Input() progress: number|null
    Platform = Platform
    /**
     * Live connection state for the tab's status dot: green while the session is open, red once it
     * closed. `unknown` draws no dot, so a tab that never connected claims nothing.
     */
    connection: 'connected' | 'disconnected' | 'unknown' = 'unknown'

    /** D. The 3s activity dot: lit by new output, extinguished by its own timer. */
    activityDot = false
    private activityDotTimer: any = null
    /** The tab whose output/session this header is currently wired to (a split leaf, not a wrapper). */
    private wiredTab: any = null
    private wiredSub: any = null

    @HostBinding('attr.role') role = 'tab'
    @HostBinding('attr.aria-selected') get ariaSelected (): string { return this.active ? 'true' : 'false' }

    constructor (
        public app: AppService,
        public config: ConfigService,
        public hostApp: HostAppService,
        private hotkeys: HotkeysService,
        private platform: PlatformService,
        private zone: NgZone,
        @Optional() @Inject(TabContextMenuItemProvider) protected contextMenuProviders: TabContextMenuItemProvider[],
    ) {
        super()
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, (hotkey) => {
            if (this.app.activeTab === this.tab) {
                if (hotkey === 'rename-tab') {
                    this.app.renameTab(this.tab)
                }
            }
        })
        this.contextMenuProviders.sort((a, b) => a.weight - b.weight)
    }

    ngOnInit () {
        // D. 3s activity dot. The terminal tab publishes every output chunk on `binaryOutput$`;
        // auditTime(120) folds a burst into one pulse so 4 MB of `cat` restarts the timer once per
        // 120ms instead of thousands of times. A non-terminal tab has no `binaryOutput$` and falls
        // back to the boolean `activity$`, so the dot still works for other tab kinds.
        //
        // The tab header is bound to `app.tabs`, which only holds SplitTabComponent wrappers — the
        // wrapper has no `binaryOutput$`, so reading `this.tab` directly never lit the dot even
        // while the leaf terminal was streaming. Resolve to the tab that owns the session first.
        this.wireSessionTab()
        // A restored tab can be a wrapper whose panes are added after the header is created, so the
        // first resolve can land on a wrapper with no children yet. Re-resolve when the split
        // reports a pane (or its initial layout), which is the moment the leaf exists.
        const container: any = this.tab
        for (const stream of [container?.initialized$, container?.tabAdded$, container?.tabAdopted$]) {
            if (stream?.subscribe) {
                this.subscribeUntilDestroyed(stream, () => this.wireSessionTab())
            }
        }
        this.subscribeUntilDestroyed(this.tab.destroyed$, () => {
            this.clearActivityDotTimer()
            this.wiredSub?.unsubscribe()
            this.wiredSub = null
        })

        this.subscribeUntilDestroyed(this.tab.progress$.pipe(
            auditTime(300),
        ), progress => {
            this.zone.run(() => {
                this.progress = progress
            })
        })
    }

    /**
     * Attach the output/session listeners to the tab that owns the session. Idempotent: a re-wire
     * for the same leaf keeps the existing subscription, so a split event cannot double-count output.
     */
    private wireSessionTab (): void {
        const sessionTab: any = resolveSessionTab(this.tab) ?? this.tab
        if (sessionTab === this.wiredTab) {
            return
        }
        this.wiredSub?.unsubscribe()
        this.wiredSub = null
        this.wiredTab = sessionTab

        const output$: any = sessionTab?.binaryOutput$
        if (output$?.pipe) {
            this.wiredSub = output$.pipe(auditTime(120)).subscribe(() => {
                this.zone.run(() => this.pulseActivityDot())
            })
        } else {
            const activity$: any = sessionTab?.activity$
            if (activity$?.subscribe) {
                this.wiredSub = activity$.subscribe((active: boolean) => {
                    if (active) {
                        this.zone.run(() => this.pulseActivityDot())
                    }
                })
            }
        }

        // The dot is a fact about the session, never about the tab's title: read the session the
        // terminal tab publishes, flip red on closed$, and leave the dot absent until there is one.
        const sessionSource: any = sessionTab?.sessionChanged$
        if (sessionSource?.subscribe) {
            this.subscribeUntilDestroyed(sessionSource, (session: any) => this.applySession(session))
        } else {
            this.applySession(sessionTab?.session ?? null)
        }
    }

    private applySession (session: any): void {
        if (!session) {
            return
        }
        this.zone.run(() => {
            this.connection = session.open === false ? 'disconnected' : 'connected'
        })
        if (session.closed$?.subscribe) {
            this.subscribeUntilDestroyed(session.closed$, () => {
                this.zone.run(() => { this.connection = 'disconnected' })
            })
        }
    }

    /** Light the dot and restart its 3s life. A new burst restarts; it never stacks timers. */
    private pulseActivityDot (): void {
        this.clearActivityDotTimer()
        this.activityDot = true
        this.activityDotTimer = setTimeout(() => {
            this.activityDotTimer = null
            this.zone.run(() => { this.activityDot = false })
        }, ACTIVITY_DOT_TTL_MS)
    }

    private clearActivityDotTimer (): void {
        if (this.activityDotTimer) {
            clearTimeout(this.activityDotTimer)
            this.activityDotTimer = null
        }
        this.activityDot = false
    }

    async buildContextMenu (): Promise<MenuItemOptions[]> {
        let items: MenuItemOptions[] = []
        // Top-level tab menu
        for (const section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(this.tab, true)))) {
            items.push({ type: 'separator' })
            items = items.concat(section)
        }
        if (this.tab instanceof SplitTabComponent) {
            const tab = this.tab.getFocusedTab()
            if (tab) {
                for (let section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(tab, true)))) {
                    // eslint-disable-next-line @typescript-eslint/no-loop-func
                    section = section.filter(item => !items.some(ex => ex.label === item.label))
                    if (section.length) {
                        items.push({ type: 'separator' })
                        items = items.concat(section)
                    }
                }
            }
        }
        // D. The three workbench actions on the tab the operator right-clicked. Closing goes through
        // `app.closeTab()` one tab at a time (a tab may still refuse to close), and the list of
        // targets comes from `tabCloseTargets()`, which can never include the current tab for
        // 關閉其他.
        const workbench: MenuItemOptions[] = [
            {
                label: TAB_MENU_LABELS.others,
                enabled: this.app.tabs.length > 1,
                click: () => this.closeTabs('others'),
            },
            {
                label: TAB_MENU_LABELS.all,
                click: () => this.closeTabs('all'),
            },
            {
                label: TAB_MENU_LABELS.split,
                enabled: this.tab instanceof SplitTabComponent,
                click: () => this.splitThisTab(),
            },
            { type: 'separator' },
        ]
        return workbench.concat(items.slice(1))
    }

    /** 關閉其他 / 關閉全部. Iterates a copy: each close removes the tab from `app.tabs`. */
    private async closeTabs (action: 'others' | 'all'): Promise<void> {
        const targets = tabCloseTargets(this.app.tabs, action, this.tab)
        for (const tab of targets) {
            try {
                await this.app.closeTab(tab, true)
            } catch (error) {
                // One wave-off must not stop the rest of the batch.
                console.warn('tab close failed', error)
            }
        }
    }

    /** 分割此 tab: split the focused pane of the tab the menu was opened on, to the right. */
    private async splitThisTab (): Promise<void> {
        if (!(this.tab instanceof SplitTabComponent)) {
            return
        }
        const target = this.tab.getFocusedTab()
        if (!target) {
            return
        }
        try {
            await this.tab.splitTab(target, 'r')
        } catch (error) {
            console.warn('split this tab failed', error)
        }
    }

    onTabDragStart (tab: BaseTabComponent) {
        this.app.emitTabDragStarted(tab)
    }

    onTabDragEnd () {
        setTimeout(() => {
            this.app.emitTabDragEnded()
            this.app.emitTabsChanged()
        })
    }

    @HostBinding('class.flex-width') get isFlexWidthEnabled (): boolean {
        return this.config.store.appearance.flexTabs
    }

    @HostListener('dblclick', ['$event']) onDoubleClick ($event: MouseEvent): void {
        this.app.renameTab(this.tab)
        $event.stopPropagation()
    }

    @HostListener('mousedown', ['$event']) async onMouseDown ($event: MouseEvent) {
        if ($event.which === 2) {
            $event.preventDefault()
        }
    }

    @HostListener('mouseup', ['$event']) async onMouseUp ($event: MouseEvent) {
        if ($event.which === 2) {
            this.app.closeTab(this.tab, true)
        }
    }

    @HostListener('contextmenu', ['$event']) async onContextMenu ($event: MouseEvent) {
        $event.preventDefault()
        this.platform.popupContextMenu(await this.buildContextMenu(), $event)
    }
}
