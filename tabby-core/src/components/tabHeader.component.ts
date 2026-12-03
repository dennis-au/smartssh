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
import { ACTIVITY_DOT_TTL_MS } from '../../../smartssh/core/workspaceLayout.mjs'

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

    /** The 3s activity dot (card D, t_275502a5): on while new output is arriving, off after 3s. */
    activityDot = false
    private activityDotTimer: any = null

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
        // 3s activity dot: every output byte lights it, and the timer is the only thing that turns it
        // off, so a burst of output does not leave a permanently lit dot.
        const activity = (this.tab as any)?.activity$
        if (activity?.subscribe) {
            this.subscribeUntilDestroyed(activity, (active: boolean) => {
                this.zone.run(() => this.setActivityDot(active))
            })
        }
        this.subscribeUntilDestroyed(this.destroyed$, () => this.setActivityDot(false))

        this.subscribeUntilDestroyed(this.tab.progress$.pipe(
            auditTime(300),
        ), progress => {
            this.zone.run(() => {
                this.progress = progress
            })
        })

        // The dot is a fact about the session, never about the tab's title: read the session the
        // terminal tab publishes, flip red on closed$, and leave the dot absent until there is one.
        const sessionSource: any = (this.tab as any)?.sessionChanged$
        if (sessionSource?.subscribe) {
            this.subscribeUntilDestroyed(sessionSource, (session: any) => this.applySession(session))
        } else {
            this.applySession((this.tab as any)?.session ?? null)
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

    /** Light/hide the 3s dot. A new burst restarts the timer instead of stacking another one. */
    private setActivityDot (active: boolean): void {
        if (this.activityDotTimer) {
            clearTimeout(this.activityDotTimer)
            this.activityDotTimer = null
        }
        this.activityDot = active
        if (active) {
            this.activityDotTimer = setTimeout(() => {
                this.activityDotTimer = null
                this.zone.run(() => { this.activityDot = false })
            }, ACTIVITY_DOT_TTL_MS)
        }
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
        return items.slice(1)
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
