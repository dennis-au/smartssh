// smartssh/app/vcredistContract.test.mjs — the JSON both entry points read must be the app's own facts.
//
// Why this file exists: `windows-checklist.ps1` no longer carries a DLL list of its own; it asks
// vcredistContract.mjs. That only removes drift if the contract is *derived* from vcredist.mjs, so this
// file pins the derivation field by field and exercises the two CLI shapes the checklist can use.
// A test that only diffed the JSON against a fixture would freeze today's values while the module
// moved underneath it, which is the drift it is supposed to prevent.
//
// Run: node smartssh/app/vcredistContract.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
import { BUTTON, dialogPlan, PRODUCT_NAME } from './vcredistStartup.mjs'
import { CONTRACT_VERSION, contractBase64, contractJson, runtimeContract } from './vcredistContract.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, 'vcredistContract.mjs')

const r = []
const t = (name, fn) => {
    try { fn(); r.push(['PASS', name]) } catch (e) { r.push(['FAIL', name + ' :: ' + e.message]) }
}

// --------------------------------------------------------------- 1. derived, not restated

t('every contract field is the constant the app decides with', () => {
    const c = runtimeContract()
    assert.equal(c.contract, CONTRACT_VERSION)
    assert.equal(c.product, PRODUCT_NAME)
    assert.deepEqual(c.dlls, [...RUNTIME_DLLS], 'the checklist must probe exactly the DLLs the app probes')
    assert.equal(c.exitCode, EXIT_CODE_MISSING_RUNTIME)
    assert.equal(c.exitCode, 3, 'the acceptance card pins exit code 3')
    assert.equal(c.titleZh, RUNTIME_TITLE_ZH)
    assert.equal(c.titleEn, RUNTIME_TITLE_EN)
    assert.equal(c.url, REDIST_URL)
    assert.equal(c.docsUrl, REDIST_DOCS_URL)
    assert.equal(c.installerName, REDIST_INSTALLER_NAME)
})

t('the dialog block is the dialog a user actually sees', () => {
    const c = runtimeContract()
    const plan = dialogPlan()
    assert.equal(c.dialog.title, plan.title)
    assert.equal(c.dialog.message, plan.message)
    assert.deepEqual(c.dialog.buttons, plan.buttons)
    assert.equal(c.dialog.cancelId, plan.cancelId)
    assert.ok(c.dialog.title.includes(RUNTIME_TITLE_ZH), 'the title must name the runtime')
    assert.ok(c.dialog.message.includes(RUNTIME_TITLE_EN), 'the message must be bilingual')
    assert.equal(c.dialog.buttons.length, 3, 'download / retry / quit — no install button without a local installer')
})

t('the contract carries no absolute path or user name (it is published in the repo and the exe)', () => {
    const text = contractJson()
    assert.ok(!/[A-Za-z]:\\\\/.test(text), `contract leaked a windows path: ${text}`)
    assert.ok(!text.includes(HERE), 'contract leaked the local checkout path')
})

// --------------------------------------------------------------- 2. the transport the checklist uses

const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'buffer' })

t('plain CLI prints UTF-8 JSON with no BOM (a BOM breaks ConvertFrom-Json on PS 5.1)', () => {
    const res = run([])
    assert.equal(res.status, 0, `exit ${res.status}: ${res.stderr?.toString()}`)
    assert.notDeepEqual([...res.stdout.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'JSON must not carry a BOM')
    const parsed = JSON.parse(res.stdout.toString('utf8'))
    assert.deepEqual(parsed, runtimeContract())
})

t('--base64 is ASCII-only and decodes to the same JSON', () => {
    const res = run(['--base64'])
    assert.equal(res.status, 0)
    const b64 = res.stdout.toString('ascii').trim()
    assert.match(b64, /^[A-Za-z0-9+/]+=*$/, 'base64 transport must not contain non-ASCII bytes')
    const decoded = Buffer.from(b64, 'base64').toString('utf8')
    assert.equal(decoded, contractJson())
    assert.deepEqual(JSON.parse(decoded), runtimeContract())
    assert.equal(b64, contractBase64())
})

t('an unknown flag is refused (exit 2) instead of printing a half contract', () => {
    const res = run(['--json'])
    assert.equal(res.status, 2)
    assert.match(res.stderr.toString('utf8'), /unknown argument/)
    assert.equal(res.stdout.length, 0, 'nothing may be printed on stdout when the invocation is wrong')
})

// --------------------------------------------------------------- report

for (const [status, name] of r) console.log(`${status}  ${name}`)
const fails = r.filter(([status]) => status === 'FAIL').length
console.log(`${r.length - fails}/${r.length} passed`)
process.exit(fails ? 1 : 0)
