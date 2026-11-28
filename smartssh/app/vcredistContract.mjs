// smartssh/app/vcredistContract.mjs — the VC++ runtime facts, published as machine-readable JSON.
//
// Why this module exists: the DLL list, the user-facing wording, the download URL and the exit code used
// to live twice — once in smartssh/app/vcredist.mjs (what the Electron main process decides with) and
// again, hand-copied, inside smartssh/verify/windows-checklist.ps1. A drift test compared the two
// strings, which catches divergence *after* it has been written but leaves two lists to edit and no
// single place a fix lands. Here the checklist asks this module (via `node … --base64`) and gets exactly
// what the app got, so there is one list.
//
// The payload is deliberately flat strings/numbers: PowerShell 5.1's ConvertFrom-Json is the consumer,
// and anything nested/optional becomes a null-vs-missing bug in a language that cannot see the types.
//
// Output is base64 on request because a redirected Windows stdout is decoded with the OEM code page:
// PowerShell 5.1 reading node's UTF-8 bytes would turn '需要' into '??'. Base64 is ASCII, so no code
// page can damage the Chinese half of the message on the way across.
//
// CLI (also the seam the checklist's `-ContractScript` uses):
//   node smartssh/app/vcredistContract.mjs            # JSON, UTF-8
//   node smartssh/app/vcredistContract.mjs --base64   # base64(UTF-8 JSON), ASCII-safe
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
    EXIT_CODE_MISSING_RUNTIME,
    REDIST_DOCS_URL,
    REDIST_INSTALLER_NAME,
    REDIST_URL,
    RUNTIME_DLLS,
    RUNTIME_TITLE_EN,
    RUNTIME_TITLE_ZH,
} from './vcredist.mjs'
import { dialogPlan, PRODUCT_NAME } from './vcredistStartup.mjs'

/** Bumped when the payload shape changes, so a consumer can refuse a contract it does not know. */
export const CONTRACT_VERSION = 1

/**
 * The contract itself. Every field is derived from vcredist.mjs / vcredistStartup.mjs — nothing is
 * spelled out again here, or the drift would simply move one file to the right.
 */
export function runtimeContract () {
    const plan = dialogPlan()
    return {
        contract: CONTRACT_VERSION,
        product: PRODUCT_NAME,
        dlls: [...RUNTIME_DLLS],
        exitCode: EXIT_CODE_MISSING_RUNTIME,
        titleZh: RUNTIME_TITLE_ZH,
        titleEn: RUNTIME_TITLE_EN,
        url: REDIST_URL,
        docsUrl: REDIST_DOCS_URL,
        installerName: REDIST_INSTALLER_NAME,
        // What the user is shown, so a consumer can quote it instead of paraphrasing it.
        dialog: {
            title: plan.title,
            message: plan.message,
            buttons: [...plan.buttons],
            cancelId: plan.cancelId,
        },
    }
}

/** The JSON text every consumer sees (one line, no BOM). */
export function contractJson () {
    return JSON.stringify(runtimeContract())
}

/** ASCII-safe transport for a redirected Windows stdout. */
export function contractBase64 () {
    return Buffer.from(contractJson(), 'utf8').toString('base64')
}

function isMain () {
    const entry = process.argv[1]
    if (!entry) return false
    const self = fileURLToPath(import.meta.url)
    return path.resolve(entry).toLowerCase() === path.resolve(self).toLowerCase()
}

if (isMain()) {
    const args = process.argv.slice(2)
    const unknown = args.filter((a) => a !== '--base64')
    if (unknown.length > 0) {
        process.stderr.write(`vcredistContract: unknown argument ${JSON.stringify(unknown[0])}\n`)
        process.exit(2)
    }
    process.stdout.write(args.includes('--base64') ? `${contractBase64()}\n` : `${contractJson()}\n`)
}
