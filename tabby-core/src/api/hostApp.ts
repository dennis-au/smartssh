import { Observable, Subject } from 'rxjs'
import { Injector } from '@angular/core'
import { Logger, LogService } from '../services/log.service'

export enum Platform {
    Linux = 'Linux',
    macOS = 'macOS',
    Windows = 'Windows',
    Web = 'Web',
}

/**
 * Provides interaction with the main process
 */
export abstract class HostAppService {
    abstract get platform (): Platform
    abstract get configPlatform (): Platform

    protected settingsUIRequest = new Subject<void>()
    protected configChangeBroadcast = new Subject<void>()
    protected logger: Logger

    /**
     * Fired when Preferences is selected in the macOS menu
     */
    get settingsUIRequest$ (): Observable<void> { return this.settingsUIRequest }

    /**
     * Ask the Settings plugin to open Preferences. The subject is protected so each host decides
     * where the request comes from; the workspace toolbar's ⚙ button (card t_275502a5) is one caller
     * and the macOS menu is the other, so both end in the same `settingsUIRequest$` subscription.
     */
    requestSettingsUI (): void {
        this.settingsUIRequest.next()
    }

    /**
     * Fired when another window modified the config file
     */
    get configChangeBroadcast$ (): Observable<void> { return this.configChangeBroadcast }

    constructor (
        injector: Injector,
    ) {
        this.logger = injector.get(LogService).create('hostApp')
    }

    abstract newWindow (): void

    /**
     * SmartSSH measurement (`SMARTSSH_MEASURE=1`): ask the host to move the window through the UI
     * case geometries so every case can be measured against a real window. Hosts that cannot resize
     * a window do nothing here; a case that is never measured keeps its declared geometry.
     */
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    requestMeasurementSweep (): void { }

    /**
     * SmartSSH measurement (`SMARTSSH_MEASURE=1`): the host stops the window at one case geometry
     * and asks this window to read the terminal viewport it has *right now*. Only the renderer can
     * tell whether the terminal got a layout at the new size, so the sweep waits for
     * `sendMeasurementReading()` instead of sampling a poll (t_b10bd9b5).
     */
    protected measurementReadRequest = new Subject<{ requestId: string, caseId: string, attempt?: number }>()
    get measurementReadRequest$ (): Observable<{ requestId: string, caseId: string, attempt?: number }> {
        return this.measurementReadRequest
    }

    /**
     * Answer a `measurementReadRequest$`. `measured` is the renderer's own verdict for the case;
     * the host retries until it is true or its budget runs out.
     */
    // eslint-disable-next-line @typescript-eslint/no-empty-function, @typescript-eslint/no-unused-vars
    sendMeasurementReading (reply: { requestId: string, caseId: string, measured: boolean, measuredViewport?: any, note?: string, attempts?: number }): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    emitReady (): void { }

    abstract relaunch (): void

    abstract quit (): void
}
