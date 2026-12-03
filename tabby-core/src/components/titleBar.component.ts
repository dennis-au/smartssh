import { Component, Input } from '@angular/core'
import { AppService, HostWindowService } from '../api'
import { connectionChip } from '../../../smartssh/core/connectionChip.mjs'
import { trustChip } from '../../../smartssh/core/trustChip.mjs'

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
     * state of the tab the operator is looking at. A non-terminal tab (Settings, start page) reports
     * no relay: red is the honest default, because nothing is registered with the relay then.
     */
    private activeState (): SmartsshTabState | null {
        return (this.app.activeTab as any as SmartsshTabState) ?? null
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
