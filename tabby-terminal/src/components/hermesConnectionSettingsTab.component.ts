import { Component, HostBinding, OnInit } from '@angular/core'

import {
    CODES,
    DEFAULT_RELAY_URL,
    listProfiles,
    statusMessage,
    testConnection,
} from '../../../smartssh/core/hermesConnection.mjs'
import {
    clearHermesToken,
    readHermesSettings,
    writeHermesSettings,
} from '../../../smartssh/app/hermesSettings.mjs'
import { settingsView } from '../../../smartssh/core/settingsView.mjs'

/**
 * Settings → 「Hermes 連線」.
 *
 * The operator picks which *existing* Hermes profile this app talks to (no profile is created for it),
 * the relay endpoint, and the bearer token. Everything that decides anything lives in
 * `smartssh/core/hermesConnection.mjs` and `smartssh/app/hermesSettings.mjs`, so this component is
 * only the form: it never invents a profile name, never builds its own wording for a failure, and
 * never keeps the token in a field the template can render.
 *
 * The token is write-only here: once saved it lives in a 0600 file, the field comes back empty, and
 * the label says whether one is stored. There is no "show token" button and there will not be one.
 */
@Component({
    selector: 'hermes-connection-settings-tab',
    templateUrl: './hermesConnectionSettingsTab.component.pug',
    styleUrls: ['./hermesConnectionSettingsTab.component.scss'],
})
export class HermesConnectionSettingsTabComponent implements OnInit {
    @HostBinding('class.content-box') true

    DEFAULT_RELAY_URL = DEFAULT_RELAY_URL
    profile = ''
    relayUrl = DEFAULT_RELAY_URL
    /** Write-only: what the user typed in this session. Saved, then cleared. Never read back. */
    tokenInput = ''
    profiles: string[] = []
    hasToken = false
    configured = false
    busy = false
    /**
     * The picker's own state, separate from the verdict: `loading` while the relay is being asked,
     * `empty` when it answered with no profiles, `error` when the list could not be fetched, `ready`
     * once there is something to choose. A blank <select> with no explanation is the defect this
     * replaces — silence is indistinguishable from "not configured".
     */
    profileState: 'loading' | 'ready' | 'empty' | 'error' = 'empty'
    /** The last verdict: `{ code, message, tone }` — the message comes from statusMessage(). */
    status: { code: string, message: string, tone: string } = { code: '', message: '', tone: '' }
    profilesMessage = ''

    ngOnInit (): void {
        this.reload()
    }

    reload (): void {
        const settings = readHermesSettings({})
        this.profile = settings.profile
        // The picker's option list comes from the relay, which is empty until refreshProfiles() runs.
        // Restoring only the model leaves the <select> without an <option> for the saved name, so the
        // browser reports selectedIndex -1 and the field renders blank while the connection works.
        // Seed the option from the settings file alone: this never invents a profile name, and it does
        // not touch the network (opening Settings must not require a reachable relay).
        this.profiles = settings.profile ? [settings.profile] : []
        this.profileState = this.profiles.length > 0 ? 'ready' : 'empty'
        this.relayUrl = settings.relayUrl || DEFAULT_RELAY_URL
        this.hasToken = settings.hasToken
        this.configured = settings.configured
        this.tokenInput = ''
        if (!settings.configured) {
            // Fail-closed is stated, never silent: the reason is the whole point.
            this.status = { code: settings.code, message: settings.message, tone: 'warning' }
        }
    }

    private savedToken (): string {
        // Read at call time and never stored on the component: no field means no binding to leak.
        const settings = readHermesSettings({})
        return settings.token ?? ''
    }

    private currentToken (): string {
        const typed = this.tokenInput.trim()
        return typed.length > 0 ? typed : this.savedToken()
    }

    async refreshProfiles (): Promise<void> {
        this.busy = true
        this.profileState = 'loading'
        try {
            const listed = await listProfiles({ relayUrl: this.relayUrl, token: this.currentToken() })
            this.profiles = listed.profiles
            this.profilesMessage = listed.message
            this.profileState = listed.ok
                ? (listed.profiles.length > 0 ? 'ready' : 'empty')
                : 'error'
            if (!listed.ok) {
                this.status = { code: listed.code, message: listed.message, tone: 'danger' }
            }
            if (listed.ok && this.profiles.length > 0 && !this.profiles.includes(this.profile)) {
                // A saved profile that the relay no longer reports stays selected until the operator
                // changes it: silently switching profiles is exactly what this card forbids.
                this.profiles = [this.profile, ...this.profiles].filter(name => name.length > 0)
            }
        } finally {
            this.busy = false
        }
    }

    async test (): Promise<void> {
        this.busy = true
        try {
            const result = await testConnection({
                profile: this.profile,
                relayUrl: this.relayUrl,
                token: this.currentToken(),
            })
            this.status = { code: result.code, message: result.message, tone: result.ok ? 'success' : 'danger' }
        } finally {
            this.busy = false
        }
    }

    /**
     * The whole page model, derived on read from the component's own fields — one token state, one set
     * of sentences (`smartssh/core/settingsView.mjs`). A getter, not a cached field, so the label flips
     * the moment `hasToken` or the typed input changes; the model itself is a pure function of a few
     * primitives, so recomputing it per change-detection pass costs nothing.
     */
    get view (): ReturnType<typeof settingsView> {
        return settingsView({
            hasToken: this.hasToken,
            tokenInput: this.tokenInput,
            status: this.status,
            configured: this.configured,
            profile: this.profile,
            profileState: this.profileState,
            profiles: this.profiles,
        })
    }

    save (): void {
        this.busy = true
        try {
            const saved = writeHermesSettings({
                profile: this.profile,
                relayUrl: this.relayUrl,
                token: this.tokenInput,
            })
            this.tokenInput = ''
            this.hasToken = saved.hasToken
            this.configured = saved.configured
            this.profile = saved.profile
            this.relayUrl = saved.relayUrl
            this.status = {
                code: CODES.ok,
                message: `已儲存：profile ${saved.profile || '（未選擇）'} → ${saved.relayUrl}（token 只存放在 0600 檔案）。`,
                tone: 'success',
            }
        } catch (error: any) {
            this.status = {
                code: String(error?.code ?? 'save_failed'),
                message: statusMessage(String(error?.code ?? ''), {}) || String(error?.message ?? error),
                tone: 'danger',
            }
        } finally {
            this.busy = false
        }
    }

    clearToken (): void {
        const settings = clearHermesToken({})
        this.hasToken = settings.hasToken
        this.configured = settings.configured
        this.status = { code: settings.code, message: settings.message, tone: 'warning' }
    }
}
