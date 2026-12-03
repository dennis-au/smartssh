import { Component, Input } from '@angular/core'
import { AppService, HostWindowService } from '../api'
import { connectionChip } from '../../../smartssh/core/connectionChip.mjs'
import { trustChip } from '../../../smartssh/core/trustChip.mjs'
import { resolveSessionTab } from '../../../smartssh/core/workspaceLayout.mjs'

/** The live SmartSSH state a terminal tab exposes for the title bar's chips. */
interface SmartsshTabState {
    smartsshConnection?: string
    smartsshArmed?: boolean
    smartsshTrust?: string
}

/** @hidden */
@Component({
    selector: 'title-bar',
    templateUrl: './titleBar.component.pug',
    styleUrls: ['./titleBar.component.scss'],
})
export class TitleBarComponent {
    @Input() hideControls: boolean

    constructor (public hostWindow: HostWindowService, private app: AppService) { }

    /**
     * The relay and armed chips belong to the workbench, not to one tab, so the title bar reports the
     * state of the tab the operator is looking at.
     *
     * `app.tabs` only holds `SplitTabComponent` wrappers, and the wrapper carries none of the
     * per-session members: reading `app.activeTab.smartsshConnection` therefore reported
     * `offline`/`unarmed` for a terminal that was in fact relayed and armed. Resolve through the
     * split tree to the tab that owns the session. A non-terminal tab (Settings, start page) has no
     * state of its own, so fall back to the most recently opened tab that does — the chips describe
     * the workbench, and red is the honest default only when nothing is registered with the relay.
     */
    private activeState (): SmartsshTabState | null {
        const active: any = resolveSessionTab(this.app.activeTab)
        if (active?.smartsshConnection) {
            return active as SmartsshTabState
        }
        for (let i = this.app.tabs.length - 1; i >= 0; i--) {
            const tab: any = resolveSessionTab(this.app.tabs[i])
            if (tab?.smartsshConnection) {
                return tab as SmartsshTabState
            }
        }
        return (active as SmartsshTabState) ?? null
    }

    get relayState (): string {
        return this.activeState()?.smartsshConnection ?? 'offline'
    }

    get relayLabel (): string {
        return connectionChip({ state: this.relayState }).label
    }

    get relayOffline (): boolean {
        return connectionChip({ state: this.relayState }).offline
    }

    get armedOn (): boolean {
        return this.activeState()?.smartsshArmed === true
    }

    get armedLabel (): string {
        const state = this.activeState()
        try {
            return trustChip({ armed: state?.smartsshArmed === true, trust: state?.smartsshTrust }).label
        } catch {
            // An armed claim the live trust level does not back must fail closed, never display.
            return trustChip({ armed: false }).label
        }
    }
}
