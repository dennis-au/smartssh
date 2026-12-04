// contract: v62
// allowlist-settings.test.mjs — the allowlist is configured in Settings, applies at once, and a
// refusal is visible.
//
// Agent command path, 2026-12-04. The operator's app answered every proposal with
// `target_not_allowed: local:22 not in SMARTSSH_ALLOWED_TARGETS (allowlist_empty)` and showed him
// nothing: the list could only be set through an environment variable nobody knew about, an empty
// list denies everything, and the refusal never reached the window.
//
// What is proven here, each with the sentence the operator reads:
//   1. one target per line, validated per line — an invalid line is red and blocks the save, never
//      silently dropped;
//   2. the saved list survives an app restart (it lives in the app config, not %APPDATA%);
//   3. a save applies to the running window without a restart (the reader is live);
//   4. SMARTSSH_ALLOWED_TARGETS, when set, locks the page read-only and wins over the saved value;
//   5. a refusal builds a visible notice with the target and a one-click 「加入允許」;
//   6. the shipped Settings page, the terminal tab and its template wire all of the above.
//
// Mutants: removing persistence, removing the notice branch, and freezing the reader must each turn
// the matching assertion red.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

import {
    EMPTY_ALLOWLIST_WARNING,
    addTargetToText,
    allowlistView,
    effectiveAllowlist,
    normalizeAllowlistText,
} from '../core/allowlistSettings.mjs'
import { rejectionNotice } from '../core/rejectionNotice.mjs'
import { registrationFor } from '../core/tabTarget.mjs'
import {
    createAllowlistReader,
    notifyAllowlistChanged,
    persistAllowlist,
    readStoredAllowlist,
    resolveAllowlist,
    serialisedAllowlist,
    subscribeAllowlistChanged,
    writeAllowlistToConfig,
} from '../app/allowlistStore.mjs'
import { createRelayClient } from '../app/relayClient.mjs'
import { createRelayWork } from '../app/relayWork.mjs'
import { createRelay } from '../relay/server.mjs'
import { createStore } from '../relay/state.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const readRepo = rel => readFileSync(join(REPO_ROOT, rel), 'utf8').replace(/\r\n/g, '\n')

const TARGET = { host: '192.168.0.196', port: 22, user: 'root' }
const TARGET_LINE = '192.168.0.196:22:root'

/** A ConfigService-shaped object: `store` is the app config, `save()` persists it. */
function configFixture (initial = '') {
    return {
        store: { smartssh: { allowedTargets: initial } },
        saves: 0,
        async save () { this.saves += 1 },
    }
}

/** A fresh app start: only the config file's contents carry over. */
function reopen (config) {
    return { store: JSON.parse(JSON.stringify(config.store)), async save () {} }
}

/* ------------------------------------------------------------------ assertions */

function assertPerLineValidation (viewOf) {
    const valid = viewOf(TARGET_LINE)
    assert.equal(valid.hasInvalid, false, 'a well-formed line is accepted')
    assert.deepEqual(valid.entries, [TARGET])
    assert.equal(valid.countLabel, '已允許 1 個目標')

    // Three shapes that must each be red, and each with its own line's reason.
    const bad = viewOf([TARGET_LINE, 'db.internal:notaPort', '10.0.0.1:22,10.0.0.2:22', '::22'].join('\n'))
    assert.equal(bad.hasInvalid, true, 'an unreadable line is refused, not dropped')
    assert.equal(bad.invalidCount, 3, 'all three bad lines are reported')
    assert.deepEqual(bad.entries, [TARGET], 'and the good line is still the only entry')
    assert.match(bad.invalidMessage, /3 行格式不合法/)
    assert.match(bad.invalidMessage, /不會被靜默丟棄/)
    assert.ok(bad.lines.filter(line => !line.ok).every(line => line.problem.length > 0),
        'every red line carries its own sentence')
    assert.ok(bad.lines.some(line => line.problem === '一行只能有一個目標'),
        'two targets on one line is its own explanation')
    // Normalising for storage keeps the typed order and never deletes a line it cannot read.
    assert.equal(normalizeAllowlistText(`${TARGET_LINE}\n\n  `), TARGET_LINE)
    assert.equal(normalizeAllowlistText(`${TARGET_LINE}\nbad:port`), `${TARGET_LINE}\nbad:port`)
}

function assertEmptyListIsStated (viewOf) {
    const view = viewOf('')
    assert.equal(view.empty, true)
    assert.equal(view.emptyWarning, EMPTY_ALLOWLIST_WARNING)
    assert.match(view.emptyWarning, /Hermes 無法送出任何命令/, 'the empty list is stated in words')
}

function assertEnvLocksThePage (viewOf, resolveOf) {
    const view = viewOf(TARGET_LINE, '10.0.0.9:22:deploy')
    assert.equal(view.locked, true, 'the environment variable locks the page')
    assert.equal(view.editable, false, 'and the textarea is read-only')
    assert.equal(view.source, 'env')
    assert.equal(view.text, '10.0.0.9:22:deploy', 'the page shows the list that is actually in force')
    assert.match(view.lockedMessage, /SMARTSSH_ALLOWED_TARGETS 有值/)
    assert.match(view.lockedMessage, /唯讀/)
    assert.match(view.label, /由環境變數鎖定/)
    // The variable wins: the saved target is not in force while it is set.
    const policy = resolveOf(TARGET_LINE, '10.0.0.9:22:deploy')
    assert.equal(policy.source, 'env')
    assert.equal(policy.raw, '10.0.0.9:22:deploy')
}

/** Persist through the store, reopen the app, and read the same list back. */
function assertPersistsAcrossRestart (writeOf, readOf) {
    const config = configFixture('')
    writeOf(config, `${TARGET_LINE}\n`)
    assert.equal(config.store.smartssh.allowedTargets, TARGET_LINE, 'the value reached the app config')
    const restarted = reopen(config)
    assert.equal(readOf(restarted.store), TARGET_LINE, 'a fresh app start reads the same list')
}

function assertRefusalIsVisible (noticeOf) {
    const notice = noticeOf({
        reason: 'target_not_allowed',
        target: TARGET,
        message: '目標 root@192.168.0.196:22 不在 SSH 目標白名單內，已拒絕。',
    })
    assert.ok(notice, 'an allowlist refusal produces a notice')
    assert.equal(notice.visible, true)
    assert.equal(notice.code, 'target_not_allowed')
    assert.match(notice.message, /目標 root@192\.168\.0\.196:22 不在允許清單，已拒絕/,
        'the sentence names the target and says it was refused')
    assert.equal(notice.canAdd, true, 'the one-click fix is offered')
    assert.equal(notice.line, TARGET_LINE)
    assert.equal(notice.addLabel, '加入允許')

    const empty = noticeOf({ reason: 'allowlist_empty', target: TARGET, message: '' })
    assert.equal(empty.code, 'allowlist_empty')
    assert.match(empty.message, /允許清單是空的/)
    // A refusal that is not about the allowlist must not raise this notice.
    assert.equal(noticeOf({ reason: 'state_refused', target: TARGET }), null)
    // A target the app cannot parse still gets a notice (silence is never acceptable), but it
    // offers no add button — there is no line to add.
    const unnameable = noticeOf({ reason: 'target_not_allowed', target: { host: '' } })
    assert.equal(unnameable.visible, true)
    assert.equal(unnameable.canAdd, false, 'a target nobody can name offers no add button')
    assert.equal(unnameable.line, '')
}

/* ------------------------------------------------------------------ 1. validation */

test('one target per line: an invalid line is red, reported, and blocks the save', () => {
    assertPerLineValidation(text => allowlistView({ text, env: '' }))
    assertEmptyListIsStated(text => allowlistView({ text, env: '' }))
})

/* ------------------------------------------------------------------ 2. persistence */

/* A ConfigService-shaped object over a REAL directory, faithful to Tabby's ConfigProxy: the object
 * the app reads (`config.store`) is a proxy, and `save()` serialises the *other* object (`_store`),
 * so a write that only reaches the proxy is lost. That split is how the first save used to vanish.
 */
function configProxyOf (real, defaults) {
    const proxy = {}
    for (const key of Object.keys(defaults)) {
        const value = defaults[key]
        if (value !== null && typeof value === 'object' && !Array.isArray(value) && !value.__nonStructural) {
            if (!real[key]) real[key] = {}
            const nested = configProxyOf(real[key], value)
            Object.defineProperty(proxy, key, { enumerable: true, configurable: false, get: () => nested })
        } else {
            Object.defineProperty(proxy, key, {
                enumerable: true,
                configurable: false,
                get: () => (real[key] !== undefined ? real[key] : value),
                set: newValue => { if (newValue === value) delete real[key]; else real[key] = newValue },
            })
        }
    }
    return proxy
}

/** The two-level dump js-yaml produces for our shape (a multi-line value becomes a block scalar). */
function dumpConfigYaml (store) {
    const allow = store.smartssh?.allowedTargets ?? ''
    const lines = [`version: ${store.version ?? 1}`, 'smartssh:']
    if (allow === '') {
        lines.push("  allowedTargets: ''")
    } else if (allow.includes('\n')) {
        lines.push('  allowedTargets: |-')
        for (const line of allow.split('\n')) lines.push(`    ${line}`)
    } else {
        lines.push(`  allowedTargets: ${allow}`)
    }
    return `${lines.join('\n')}\n`
}

/** A fresh app config directory: `save()` writes the file, `readRaw()` prints the same text. */
function createConfigService (dir) {
    const file = join(dir, 'config.yaml')
    const real = existsSync(file) ? { smartssh: { allowedTargets: serialisedAllowlist(readFileSync(file, 'utf8')) ?? '' } } : { version: 1 }
    return {
        file,
        store: configProxyOf(real, { smartssh: { allowedTargets: '' } }),
        saves: 0,
        async save () {
            this.saves += 1
            writeFileSync(file, dumpConfigYaml(real))
        },
        readRaw () { return dumpConfigYaml(real) },
    }
}

/**
 * R1: a BRAND NEW config directory, the FIRST save, then the file is read at once.
 *
 * No second save, no waiting: the promise resolving is the proof that the value is on disk. The
 * old code printed 「已允許 1 個目標」 and only wrote later (or never), so this assertion is the
 * contract, not a timing hint.
 */
async function assertFirstSaveLandsOnDisk (persistOf) {
    const dir = mkdtempSync(join(tmpdir(), 'smartssh-first-save-'))
    roots.push(dir)
    const config = createConfigService(dir)
    assert.equal(existsSync(config.file), false, 'the directory is new: there is no config file yet')

    const result = await persistOf({ config, text: `${TARGET_LINE}\n` })
    assert.equal(result.saved, true)
    assert.equal(result.value, TARGET_LINE, 'a trailing newline is normalised away')

    // Read the file the instant the save resolved — the "immediately close the app" case.
    const onDisk = readFileSync(config.file, 'utf8')
    assert.equal(serialisedAllowlist(onDisk), TARGET_LINE,
        'the FIRST save is readable from config.yaml before anything else happens')

    // A fresh app start over the same directory reads the same list back.
    assert.equal(readStoredAllowlist(createConfigService(dir).store), TARGET_LINE,
        'a restarted app reads the list the first save wrote')

    // A list of several targets survives too (the block-scalar form in the file).
    const two = `${TARGET_LINE}\n10.0.0.9:22:deploy`
    await persistOf({ config, text: two })
    assert.equal(serialisedAllowlist(readFileSync(config.file, 'utf8')), two)
    // An emptied list is persisted as an explicit empty value, not a missing key.
    await persistOf({ config, text: '' })
    assert.equal(serialisedAllowlist(readFileSync(config.file, 'utf8')), '',
        'clearing the list is written to the file as an empty list')
}

test('the FIRST allowlist save is on disk before it reports success', async () => {
    await assertFirstSaveLandsOnDisk(persistAllowlist)
})

test('the Settings list is persisted and survives an app restart', () => {
    assertPersistsAcrossRestart(writeAllowlistToConfig, readStoredAllowlist)
})

/* ------------------------------------------------------------------ 3. live */

/**
 * Drive a real relay: an empty list refuses the first proposal; the operator saves the target in
 * Settings (same process, no restart) and the very next proposal reaches the bar.
 */
async function immediateEffectCase (makeReader) {
    process.env.RELAY_TOKEN = 'allowlist-settings-e2e-token'
    const token = process.env.RELAY_TOKEN
    const store = createStore()
    const server = createRelay({ store })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseUrl = `http://127.0.0.1:${server.address().port}`
    const client = createRelayClient({ baseUrl, token, timeoutMs: 2000 })
    const config = configFixture('')
    const proposed = []
    const events = []
    const work = createRelayWork({
        client,
        service: { propose: item => proposed.push(item), armed: () => true, noteOffline: () => {} },
        tabId: 'tab-live', sessionId: 'sess-live', host: TARGET.host,
        allowlist: makeReader({ config, env: {} }),
        target: TARGET,
        capture: () => ({ lines: ['x'], fromLine: 1, toLine: 1 }),
        onProposal: item => { proposed.push(item); return { queued: true } },
        onEvent: event => events.push(event),
    })
    const propose = async label => fetch(`${baseUrl}/v1/proposal`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
            tab_id: 'tab-live', session_id: 'sess-live', risk: 'read', command: 'whoami', why: label,
        }),
    }).then(response => response.json())
    try {
        await client.registerTab({ tabId: 'tab-live', sessionId: 'sess-live', ...registrationFor(TARGET) })
        const first = await propose('before save')
        await work.poll()
        const firstStatus = store.getProposal(first.proposal_id).body.status

        // THE SAVE: same config object, same work loop, no restart of anything.
        writeAllowlistToConfig(config, TARGET_LINE)

        const second = await propose('after save')
        await work.poll()
        const secondStatus = store.getProposal(second.proposal_id).body.status
        return { firstStatus, secondStatus, proposed: proposed.length, events }
    } finally {
        work.stop()
        await new Promise(resolvePromise => { server.close(resolvePromise); server.closeAllConnections?.() })
        delete process.env.RELAY_TOKEN
    }
}

function assertSaveAppliesWithoutRestart (result) {
    assert.equal(result.firstStatus, 'rejected', 'with an empty list the proposal is refused')
    assert.equal(result.secondStatus, 'proposed',
        'after the Settings save the next proposal reaches the bar — no restart')
    assert.equal(result.proposed, 1)
    assert.ok(result.events.some(event => event.type === 'proposal_rejected'),
        'and the refusal was reported to the app (the notice has something to show)')
}

test('a Settings save applies to the running window without a restart', async () => {
    assertSaveAppliesWithoutRestart(await immediateEffectCase(createAllowlistReader))
})

/* ------------------------------------------------------------------ 4. environment lock */

test('SMARTSSH_ALLOWED_TARGETS locks the page read-only and wins over the saved list', () => {
    assertEnvLocksThePage(
        (text, env) => allowlistView({ text, env }),
        (stored, env) => effectiveAllowlist({ stored, env }),
    )
    // The resolver the tabs use agrees: not locked by default, so an app with no env is fully usable.
    const config = configFixture(TARGET_LINE)
    const unlocked = resolveAllowlist({ config, env: {} })
    assert.equal(unlocked.locked, false)
    assert.equal(unlocked.source, 'settings')
    assert.equal(unlocked.raw, TARGET_LINE)
})

/* ------------------------------------------------------------------ 5. visible refusal */

test('a refusal is visible: the target, the sentence, and a one-click 加入允許', () => {
    assertRefusalIsVisible(rejectionNotice)
    // The one click really fixes it: the line is appended to the saved text and the same target is
    // then allowed by the same list.
    const next = addTargetToText('', TARGET)
    assert.equal(next, TARGET_LINE)
    assert.equal(addTargetToText(next, TARGET), TARGET_LINE, 'adding twice changes nothing')
    const config = configFixture('')
    writeAllowlistToConfig(config, next)
    const policy = resolveAllowlist({ config, env: {} })
    assert.equal(policy.raw, TARGET_LINE)
    // A notice for a target that is still missing keeps the add action; a locked list says so.
    const locked = rejectionNotice({ reason: 'target_not_allowed', target: TARGET })
    assert.equal(locked.canAdd, true)
})

test('an allowlist save is broadcast, so a running tab can re-register and clear the notice', () => {
    const seen = []
    const off = subscribeAllowlistChanged(event => seen.push(event))
    try {
        const config = configFixture('')
        writeAllowlistToConfig(config, TARGET_LINE)
        const event = notifyAllowlistChanged({ source: 'settings' })
        assert.equal(event.source, 'settings')
        assert.ok(seen.length >= 1, 'the save is announced')
        assert.ok(Number.isSafeInteger(seen[seen.length - 1].version))
    } finally {
        off()
    }
})

/* ------------------------------------------------------------------ 6. the shipped wiring */

function assertSettingsPageWiresTheAllowlist (component, pug) {
    assert.match(component, /persistAllowlist\(\{ config: this\.config, text: this\.allowlistText \}\)/,
        '儲存 writes AND persists the list in one call')
    assert.match(component, /await persistAllowlist/, 'the save is awaited, not fire-and-forget')
    assert.doesNotMatch(component, /void this\.config\.save\(\)/,
        'a fire-and-forget save is how the first save was lost (R1)')
    assert.match(component, /notifyAllowlistChanged\(\{ source: 'settings' \}\)/,
        'the save is announced to the running tabs')
    assert.match(component, /get allowlist \(\): ReturnType<typeof allowlistView>/,
        'the page model is derived on read, so a red line is red while typing')
    assert.match(component, /if \(list\.hasInvalid\) \{[\s\S]*?return\n {12}\}/,
        'an invalid line blocks the save instead of being dropped')
    assert.match(pug, /\[\(ngModel\)\]='allowlistText'/, 'the textarea is bound to the list')
    assert.match(pug, /\[readOnly\]='allowlist\.locked'/, 'the environment lock makes it read-only')
    assert.match(pug, /data-allowlist-locked='true'/, 'the lock is stated on the page')
    assert.match(pug, /data-allowlist-empty='true'/, 'an empty list is stated on the page')
    assert.match(pug, /\{\{allowlist\.invalidMessage\}\}/, 'a red line is stated on the page')
}

function assertShippedRefusalNotice (base, tabPug) {
    assert.match(base, /if \(event\?\.type === 'proposal_rejected'\) \{\s*this\.zone\.run\(\(\) => this\.showSmartSSHRejection\(event\)\)/,
        'the tab reacts to a refusal')
    assert.match(base, /notice = rejectionNotice\(\{/, 'through the one notice model')
    assert.match(base, /async allowSmartSSHRejectedTarget \(\): Promise<void>/, 'with the one-click fix')
    assert.match(tabPug, /\[attr\.data-smartssh-notice\]='smartsshNotice\.code'/,
        'the template renders the notice')
    assert.match(tabPug, /\(click\)='allowSmartSSHRejectedTarget\(\)'/, 'and its 加入允許 button')
    assert.match(tabPug, /\(click\)='dismissSmartSSHRejection\(\)'/, 'and its 關閉 button')
}

test('the shipped Settings page, terminal tab and templates wire persistence, lock and notice', () => {
    assertSettingsPageWiresTheAllowlist(
        readRepo('tabby-terminal/src/components/hermesConnectionSettingsTab.component.ts'),
        readRepo('tabby-terminal/src/components/hermesConnectionSettingsTab.component.pug'),
    )
    assertShippedRefusalNotice(
        readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts'),
        readRepo('tabby-terminal/src/components/baseTerminalTab.component.pug'),
    )
    // The config default is what makes the section writable through the ConfigProxy.
    assert.match(readRepo('tabby-terminal/src/config.ts'), /smartssh: \{\s*allowedTargets: '',\s*\}/)
})

/* ------------------------------------------------------------------ 7. mutants */

function mutatedTree () {
    const root = mkdtempSync(join(tmpdir(), 'smartssh-allowlist-settings-'))
    cpSync(join(REPO_ROOT, 'smartssh/core'), join(root, 'core'), { recursive: true })
    cpSync(join(REPO_ROOT, 'smartssh/app'), join(root, 'app'), { recursive: true })
    return root
}

function mutate (file, from, to) {
    // A Windows checkout (Git for Windows' core.autocrlf=true on the CI runner) hands us CRLF,
    // while every anchor below is written with '\n'. Normalise before matching so this mutant
    // works on both platforms — run 134 died on `mutant anchor not found` for exactly that reason.
    const original = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    assert.ok(original.includes(from), `mutant anchor not found in ${file}: ${from}`)
    writeFileSync(file, original.replace(from, to))
}

const roots = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

test('mutant: a delayed (fire-and-forget) save reddens the first-save assertion', async () => {
    const root = mutatedTree()
    roots.push(root)
    const file = join(root, 'app/allowlistStore.mjs')
    // The exact R1 defect: the save is started but not awaited, so "saved" is reported before the
    // file exists and closing the window right after the click loses the list.
    mutate(file,
        '  try {\n    await config.save()',
        '  try {\n    setTimeout(() => { void config.save().catch(() => null) }, 60)')
    const mutated = await import(`${pathToFileURL(file).href}?mutant=${Date.now()}`)
    await assert.rejects(
        () => assertFirstSaveLandsOnDisk(mutated.persistAllowlist),
        'a build whose save is not awaited must be red on "the first save is on disk"',
    )
})

test('mutant: no persistence reddens the restart assertion', async () => {
    const root = mutatedTree()
    roots.push(root)
    const file = join(root, 'app/allowlistStore.mjs')
    // The exact defect: the write reports success but the config never learns the value.
    mutate(file, '  const value = normalizeAllowlistText(text)\n  const section = config.store[CONFIG_SECTION]',
        '  const value = normalizeAllowlistText(text)\n  if (value) return value\n  const section = config.store[CONFIG_SECTION]')
    const mutated = await import(`${pathToFileURL(file).href}?mutant=${Date.now()}`)
    assert.equal(mutated.readStoredAllowlist(configFixture('').store), '', 'the mutant has no stored value yet')
    assert.throws(
        () => assertPersistsAcrossRestart(mutated.writeAllowlistToConfig, mutated.readStoredAllowlist),
        'a build that does not persist must be red',
    )
})

test('mutant: a frozen reader reddens "the save applies without a restart"', async () => {
    const root = mutatedTree()
    roots.push(root)
    const file = join(root, 'app/allowlistStore.mjs')
    // The defect: the reader captures the policy at tab start, so a save is invisible until restart.
    mutate(file,
        '  return () => resolveAllowlist({ config, env }).raw',
        '  const frozen = resolveAllowlist({ config, env }).raw\n  return () => frozen')
    const mutated = await import(`${pathToFileURL(file).href}?mutant=${Date.now()}`)
    const result = await immediateEffectCase(mutated.createAllowlistReader)
    assert.equal(result.secondStatus, 'rejected', 'the mutant never sees the save')
    assert.throws(() => assertSaveAppliesWithoutRestart(result),
        'a build with a frozen reader must be red on the no-restart assertion')
})

test('mutant: removing the notice branch reddens the visible-refusal assertion', () => {
    const base = readRepo('tabby-terminal/src/api/baseTerminalTab.component.ts')
    const mutated = base.replace(
        /if \(event\?\.type === 'proposal_rejected'\) \{\s*this\.zone\.run\(\(\) => this\.showSmartSSHRejection\(event\)\)\s*\}/,
        '',
    )
    assert.notEqual(mutated, base, 'the mutant applied')
    assert.throws(
        () => assertShippedRefusalNotice(mutated, readRepo('tabby-terminal/src/components/baseTerminalTab.component.pug')),
        'a build that refuses silently must be red',
    )
})
