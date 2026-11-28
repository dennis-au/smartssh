// contract: v59
// consent-ui.test.mjs — the source-level half of contract v3's consent gate.
//
// A safety gate that no production code arms is indistinguishable from a missing feature: the app
// shipped with askConsent() intact but nothing passing `confirmText`, so every `want_text:true`
// request was declined as `no_ui` and `include_text` could never succeed. These assertions pin the
// wiring itself — one production createRelayWork() call, passing the consent port, whose dialog
// renders only the frozen copy and resolves the literal `true` from the allow button alone — and
// each one carries its own reverse mutant, so putting the dead path back turns this file red.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// The Windows runner checks the repo out with CRLF, and every mutation below is line-based, so the
// source is normalised on read: a mutant that silently fails to apply would make its assertion
// vacuous (and did — run 55 red on Windows only).
const read = path => readFileSync(join(REPO_ROOT, path), 'utf8').replace(/\r\n/g, '\n')
const stripComments = text => text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')

/** Production sources only: test fixtures and the harness are not call sites. */
const PRODUCTION_DIRS = ['tabby-terminal/src', 'app/src', 'smartssh/app', 'smartssh/core']
const SKIP = /(\.test\.mjs|\.spec\.ts|\.d\.ts)$/

function productionFiles (dir = '') {
    const found = []
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
        const path = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) found.push(...productionFiles(path))
        else if (/(\.ts|\.mjs)$/.test(entry.name) && !SKIP.test(entry.name)) {
            found.push({ path, text: stripComments(read(path)) })
        }
    }
    return found
}

/** The whole argument list of the `callee(` call starting at its first occurrence. */
function callBlock (source, callee) {
    const start = source.indexOf(`${callee}(`)
    assert.notEqual(start, -1, `${callee}() is missing`)
    let depth = 0
    for (let i = source.indexOf('(', start); i < source.length; i++) {
        if (source[i] === '(') depth++
        else if (source[i] === ')' && --depth === 0) return source.slice(start, i + 1)
    }
    throw new Error(`unbalanced parentheses after ${callee}(`)
}

/**
 * Exactly one production caller, in the terminal tab. Two callers would mean two poll loops asking
 * for the same read (two dialogs, two pushes); none would mean the feature is dead again.
 */
export function assertSingleCallSite (files) {
    const hits = files
        .map(file => ({ path: file.path, count: file.text.split('createRelayWork(').length - 1 }))
        .filter(hit => hit.count > 0)
    assert.equal(hits.length, 1, `expected one production createRelayWork() call site, found ${JSON.stringify(hits)}`)
    assert.equal(hits[0].path, 'tabby-terminal/src/api/baseTerminalTab.component.ts',
        'the production call site must be the terminal tab that owns the buffer')
    assert.equal(hits[0].count, 1, 'a second call in the same file would poll and ask twice')
}

/** The call site must hand askConsent() a real port — the consent port module, not a stub. */
export function assertConfirmTextWired (componentSource) {
    const block = callBlock(componentSource, 'createRelayWork')
    assert.match(block, /\bconfirmText\s*:\s*createConfirmText\(/, 'createRelayWork() must pass confirmText: createConfirmText(...)')
    assert.match(block, /\bopen\s*:\s*async\b/, 'the port must open the app dialog')
    assert.match(block, /\.open\(\s*SmartSSHConsentComponent\b/, 'the opener must open the consent dialog component')
    assert.match(componentSource, /from '\.\.\/\.\.\/\.\.\/smartssh\/app\/consentDialog\.mjs'/,
        'the port module must be imported from the app-side module the behaviour test drives')
    assert.match(componentSource, /import\s*\{\s*SmartSSHConsentComponent\s*\}/,
        'the dialog component must be imported by the tab that opens it')
}

/**
 * The dialog renders the frozen copy and nothing of its own: title/body/allow/decline all come
 * from consentPrompt(), and the only exits are close(true) on allow and close(false) on decline.
 */
export function assertDialogRendersFrozenCopy (consentSource) {
    const template = stripComments(consentSource)
    for (const field of ['title', 'body', 'allow', 'decline']) {
        assert.match(template, new RegExp(`\\{\\{\\s*prompt\\?\\.${field}\\s*\\}\\}`),
            `the dialog must render consentPrompt().${field}, not its own words`)
    }
    assert.doesNotMatch(template, /[\u4e00-\u9fff]/, 'the dialog must not carry its own copy (t_9fbac567 froze it)')
    assert.match(template, /allow\s*\(\s*\)\s*:\s*void\s*\{\s*this\.modalInstance\.close\(true\)\s*\}/,
        'only the allow button closes with the literal true')
    assert.match(template, /decline\s*\(\s*\)\s*:\s*void\s*\{\s*this\.modalInstance\.close\(false\)\s*\}/,
        'the decline button closes with false, never true')
    assert.doesNotMatch(template, /close\(\s*(?:'[^']*'|"[^"]*"|1)\s*\)/, 'no truthy non-true close value')
}

/**
 * An undeclared component makes NgbModal.open() throw at runtime, which the port turns into a
 * decline — i.e. the dialog would exist, compile, and never be shown.
 */
export function assertDialogDeclared (indexSource) {
    const declared = /declarations\s*:\s*\[([\s\S]*?)\]/.exec(indexSource)?.[1] ?? ''
    assert.match(declared, /\bSmartSSHConsentComponent\b/,
        'SmartSSHConsentComponent must be declared in the terminal NgModule or NgbModal cannot open it')
    assert.match(indexSource, /import\s*\{\s*SmartSSHConsentComponent\s*\}/, 'the declaration must be imported')
}

const component = read('tabby-terminal/src/api/baseTerminalTab.component.ts')
const consent = read('tabby-terminal/src/components/smartsshConsent.component.ts')
const indexTs = read('tabby-terminal/src/index.ts')

test('exactly one production createRelayWork() call, in the terminal tab', () => {
    const files = PRODUCTION_DIRS.flatMap(dir => productionFiles(dir))
    assert.doesNotThrow(() => assertSingleCallSite(files))

    // Reverse mutant: the dead-path regression is a second caller (or none) — both must be red.
    const extra = [...files, { path: 'tabby-terminal/src/api/other.component.ts', text: 'createRelayWork(' }]
    assert.throws(() => assertSingleCallSite(extra), /expected one production/)
    assert.throws(() => assertSingleCallSite(files.filter(file => !file.text.includes('createRelayWork('))),
        /expected one production/)
})

test('the call site passes the consent port that opens the app dialog', () => {
    assert.doesNotThrow(() => assertConfirmTextWired(component))

    // Reverse mutant: the shipped defect — no confirmText at all.
    const withoutPort = callBlock(component, 'createRelayWork')
        .replace(/\n[^\n]*\bconfirmText\s*:[\s\S]*?\}\),\n/, '\n')
    assert.notEqual(withoutPort, callBlock(component, 'createRelayWork'))
    assert.throws(() => assertConfirmTextWired(component.replace(callBlock(component, 'createRelayWork'), withoutPort)),
        /must pass confirmText/)

    // Reverse mutant: a stub that always allows, without the dialog.
    const stubbed = component.replace(/\bconfirmText\s*:\s*createConfirmText\(\{[\s\S]*?\}\),/,
        'confirmText: async () => true,')
    assert.throws(() => assertConfirmTextWired(stubbed), /must pass confirmText/)
})

test('the dialog renders the frozen copy and closes true only from the allow button', () => {
    assert.doesNotThrow(() => assertDialogRendersFrozenCopy(consent))

    // Reverse mutant: a hard-coded label instead of the prompt's own allow text.
    const hardCoded = consent.replace(/\{\{\s*prompt\?\.allow\s*\}\}/, '允許讀取一次')
    assert.throws(() => assertDialogRendersFrozenCopy(hardCoded), /consentPrompt\(\)\.allow/)

    // Reverse mutant: decline that reports consent.
    const consentingDecline = consent.replace('this.modalInstance.close(false)', 'this.modalInstance.close(true)')
    assert.throws(() => assertDialogRendersFrozenCopy(consentingDecline), /decline button/)

    // Reverse mutant: the old truthy-string close, which askConsent() would refuse anyway but
    // which hides the bug at the dialog layer instead of fail-closing where it is written.
    const stringClose = consent.replace('this.modalInstance.close(true)', `this.modalInstance.close('allow')`)
    assert.throws(() => assertDialogRendersFrozenCopy(stringClose), /literal true|truthy non-true/)
})

test('the dialog component is declared in the terminal module so NgbModal can open it', () => {
    assert.doesNotThrow(() => assertDialogDeclared(indexTs))

    // Reverse mutant: declared but never registered — open() throws and every read is declined.
    const undeclared = indexTs.replace(/\n\s*SmartSSHConsentComponent,\n/, '\n')
    assert.notEqual(undeclared, indexTs)
    assert.throws(() => assertDialogDeclared(undeclared), /must be declared/)
})
