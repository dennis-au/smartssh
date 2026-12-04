import { Component, HostBinding, OnDestroy, OnInit } from '@angular/core'
import { ConfigService } from 'tabby-core'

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
import {
    applyRelayRewire,
    connectionChanged,
    disableRelayRewire,
    savedRewireStatus,
    subscribeRelayRewire,
} from '../../../smartssh/app/relayRewire.mjs'
import {
    envAllowlist,
    notifyAllowlistChanged,
    persistAllowlist,
    readStoredAllowlist,
} from '../../../smartssh/app/allowlistStore.mjs'
import { allowlistView } from '../../../smartssh/core/allowlistSettings.mjs'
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
export class HermesConnectionSettingsTabComponent implements OnInit, OnDestroy {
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
    /** F1: the live rewire subscription. The chip follows the connection, never the save. */
    private rewireUnsubscribe: (() => void)|null = null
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
    /**
     * Settings → 「允許的目標」 (agent command path, 2026-12-04).
     *
     * One `host:port[:user]` per line, seeded from the app config and — when
     * SMARTSSH_ALLOWED_TARGETS is set — from that variable instead, read-only, because the variable
     * wins. The saved value is what a running tab applies to the very next proposal.
     */
    allowlistText = ''

    /**
     * A field, not a constructor parameter property: `private config: ConfigService` in the
     * signature is non-erasable TypeScript syntax, and the contract suites load this shipped
     * component in plain node by stripping types (`settings-restore.test.mjs`). Angular's DI reads
     * the parameter's type metadata, which a plain parameter keeps.
     */
    config: ConfigService

    constructor (config: ConfigService) {
        this.config = config
    }

    ngOnInit (): void {
        this.reload()
        // F1: the verdict chip is a view of the LIVE connection. A save flips it to 連線中, the
        // handshake's answer flips it to 成功/失敗 — it can never say 成功 while the window is still
        // talking to the relay the operator just left.
        this.rewireUnsubscribe = subscribeRelayRewire((event: any) => {
            if (event?.type === 'detach') {
                this.status = {
                    code: 'rewiring',
                    tone: 'connecting',
                    message: `已停止舊 relay 連線，正在用 ${this.relayUrl} 重連（重連中）。`,
                }
                return
            }
            if (event?.type === 'attach') {
                const tabs = Number.isFinite(event?.tabs) ? Number(event.tabs) : 0
                this.status = {
                    code: CODES.ok,
                    tone: 'success',
                    message: `已連上 relay ${this.relayUrl}（${tabs} 個 tab 註冊中）：新設定已生效，不需要重新啟動 app。`,
                }
                return
            }
            if (event?.type === 'error') {
                const reason = String(event?.reason ?? 'relay_unreachable')
                this.status = {
                    code: reason,
                    tone: 'danger',
                    message: `重連失敗（${reason}）：${this.relayUrl} 不接受這次連線。${String(event?.message ?? '')}`.trim(),
                }
            }
        })
    }

    ngOnDestroy (): void {
        this.rewireUnsubscribe?.()
        this.rewireUnsubscribe = null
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
        // The allowlist half of the page: the saved text, or the environment list when it is set.
        this.allowlistText = allowlistView({
            text: readStoredAllowlist(this.config?.store),
            env: envAllowlist(),
        }).text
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

    /**
     * The 「允許的目標」 page model — a getter, not a cached field, so a red line turns red while the
     * operator types and the lock note appears the moment the environment variable is present.
     * Named `allowlist` (not `allowlistView`) so the imported pure function stays callable.
     */
    get allowlist (): ReturnType<typeof allowlistView> {
        return allowlistView({
            text: this.allowlistText,
            env: envAllowlist(),
        })
    }

    async save (): Promise<void> {
        this.busy = true
        try {
            // The allowlist is validated and saved first, and an invalid line stops the save: the
            // card forbids silently dropping what the operator typed.
            const list = this.allowlist
            if (list.hasInvalid) {
                this.status = { code: 'allowlist_invalid', tone: 'danger', message: list.invalidMessage }
                return
            }
            let allowlistNote = ''
            if (list.editable) {
                // R1: the very first save has to be ON DISK before this page says "saved". The
                // result is awaited (no fire-and-forget write that a window close can cancel) and
                // read back from the serialised config, so a write that never reached the store
                // is an error here instead of a green line plus an empty policy.
                const persisted = await persistAllowlist({ config: this.config, text: this.allowlistText })
                // Applied to the running window by the live reader — no restart (agent command
                // path, 2026-12-04).
                notifyAllowlistChanged({ source: 'settings' })
                this.allowlistText = persisted.value
                allowlistNote = persisted.value.length > 0
                    ? `允許的目標：${list.entries.length} 個（已即時生效）。`
                    : '允許的目標：空白 — Hermes 無法送出任何命令。'
            } else {
                allowlistNote = `允許的目標由 ${envAllowlist() ? 'SMARTSSH_ALLOWED_TARGETS' : '環境變數'} 鎖定（唯讀），以環境變數為準。`
            }
            const before = readHermesSettings({})
            const typed = this.tokenInput
            const saved = writeHermesSettings({
                profile: this.profile,
                relayUrl: this.relayUrl,
                token: typed,
            })
            this.tokenInput = ''
            this.hasToken = saved.hasToken
            this.configured = saved.configured
            this.profile = saved.profile
            this.relayUrl = saved.relayUrl
            const changed = connectionChanged({ previous: before, relayUrl: saved.relayUrl, token: typed })
            if (!changed) {
                this.status = {
                    code: CODES.ok,
                    message: `已儲存：profile ${saved.profile || '（未選擇）'} → ${saved.relayUrl}（連線設定沒有改變，現有 relay 連線保持原狀）。${allowlistNote}`,
                    tone: 'success',
                }
                return
            }
            // F1: the running window is rewired now — never "restart the app to apply".
            this.status = savedRewireStatus({ relayUrl: saved.relayUrl, profile: saved.profile })
            void applyRelayRewire({
                relayUrl: saved.relayUrl,
                token: saved.token,
                profile: saved.profile,
                reason: 'settings_save',
            })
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
        // A removed credential is a connection change too: the running tab must stop, not keep
        // polling a relay it can no longer authenticate against.
        try {
            disableRelayRewire({ reason: 'token_cleared' })
        } catch { /* the panel keeps working even if the hub is unavailable */ }
    }
}
