// Types for vcredistStartup.mjs, consumed by the Electron main process (TS) at build time.
export declare const PRODUCT_NAME: string
export declare const BUTTON: {
    readonly INSTALL: 'install'
    readonly DOWNLOAD: 'download'
    readonly RETRY: 'retry'
    readonly QUIT: 'quit'
}
export declare const MAX_DIALOG_ATTEMPTS: number

export interface DialogPlan {
    title: string
    message: string
    detail: string
    ids: string[]
    buttons: string[]
    defaultId: number
    cancelId: number
}

export interface RuntimeProbeCheck {
    ok?: boolean
    message?: string
    dirs?: string[]
    missing?: { dll: string }[]
    installerPath?: string | null
}

export interface StartupOutcome {
    action: 'continue' | 'exit'
    exitCode: 0 | 3
    reason: 'runtime-detected' | 'runtime-installed' | 'user-quit' | 'window-closed' | 'dialog-failed' | 'too-many-attempts'
    attempts: number
    dialogs: (DialogPlan & { choice: string })[]
    probes: { ok: boolean, missing: string[] }[]
    installerRuns: { path: string | null, exitCode: number | null }[]
    openedUrls: string[]
}

export declare function dialogPlan (input?: {
    detail?: string
    hasInstaller?: boolean
    product?: string
}): DialogPlan

export declare function resolveMissingRuntime (input: {
    first: RuntimeProbeCheck
    probe: () => RuntimeProbeCheck | Promise<RuntimeProbeCheck>
    showDialog: (plan: DialogPlan) => number | string | Promise<number | string>
    openExternal?: (url: string) => unknown | Promise<unknown>
    runInstaller?: (path: string | null) => number | null | Promise<number | null>
    log?: (line: string) => void
    product?: string
    maxAttempts?: number
}): Promise<StartupOutcome>
