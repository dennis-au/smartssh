// contract: v59
// ngmodule-scope.test.mjs — the Angular template scope the bar actually needs.
//
// Every other SmartSSH UI test renders the component directly (`new SmartSSHBarComponent()` or a
// string check on the pug), which bypasses NgModule scope entirely. That is why v1.0.249 shipped a
// `<smartssh-bar>` host with 0 children and no `_nghost-*` while the whole suite was green:
//
//   * `smartssh-bar` lives in tabby-terminal's `baseTerminalTab.component.pug`;
//   * that template is rendered by components in OTHER plugins — tabby-local's TerminalTabComponent
//     and tabby-ssh's SSHTabComponent, both `template: BaseTerminalTabComponent.template`;
//   * an Angular template resolves element selectors from its own module's declarations plus the
//     *exports* of the modules it imports. TabbyTerminalModule declared SmartSSHBarComponent twice
//     and exported it zero times, so the element was unknown: production mode reports nothing and
//     leaves an inert, childless host.
//
// This file derives the check from the sources instead of naming one selector: find the templates
// that a foreign module renders, extract every custom element they use, and require each one to be
// declared *and* exported by the module that owns it. Each assertion carries a reverse mutant so a
// checker that always passes cannot go green.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// The Windows runner checks out with CRLF and every mutant below is line-based, so normalise on read.
const read = path => readFileSync(join(REPO_ROOT, path), 'utf8').replace(/\r\n/g, '\n')

const stripComments = text => text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')

function walk (dir) {
    const found = []
    if (!existsSync(join(REPO_ROOT, dir))) return found
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'dist') continue
            found.push(...walk(path))
        } else if (/\.(ts|pug)$/.test(entry.name)) {
            found.push(path)
        }
    }
    return found
}

/** Every top-level Tabby plugin except tabby-terminal — the modules that can render its templates. */
const FOREIGN_PLUGINS = readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^tabby-/.test(entry.name) && entry.name !== 'tabby-terminal')
    .map(entry => entry.name)

/* ------------------------------------------------------------------ source parsing */

/** The `declarations: [...]` / `exports: [...]` array of an @NgModule, located by its block bounds. */
function moduleArray (moduleSource, key) {
    const open = new RegExp(`^[ \\t]*${key}\\s*:\\s*\\[`, 'm').exec(moduleSource)
    assert.ok(open, `@NgModule has no ${key}: [...] array`)
    const start = open.index + open[0].length
    const end = moduleSource.indexOf(']', start)
    assert.ok(end > start, `@NgModule ${key} array is not closed`)
    return { start, end, text: moduleSource.slice(start, end) }
}

function moduleEntries (moduleSource, key) {
    return stripComments(moduleArray(moduleSource, key).text)
        .split(',')
        .map(entry => entry.trim())
        .filter(Boolean)
}

/** Replace one array's contents: the mutation path every reverse mutant below goes through. */
function withArray (moduleSource, key, entries) {
    const { start, end } = moduleArray(moduleSource, key)
    return `${moduleSource.slice(0, start)}\n        ${entries.join(',\n        ')},\n    ${moduleSource.slice(end)}`
}

/**
 * Custom element selectors used by a Pug template: a kebab-case tag at the start of a line, i.e. a
 * token followed by `(`, `.`, `#`, `:` or whitespace. `.class`, `#ref`, `[prop]`, `(event)` and
 * `attr=value` line starts cannot match, which is what keeps attribute blocks out.
 */
function customSelectors (pugText) {
    const found = new Set()
    for (const match of pugText.matchAll(/^[ \t]*([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?=[(.#:\s]|$)/gm)) {
        found.add(match[1])
    }
    return [...found].sort()
}

/** selector -> component class, for every component the owning plugin declares. */
function selectorIndex (pluginDir) {
    const index = {}
    for (const path of walk(`${pluginDir}/src`)) {
        if (!path.endsWith('.ts')) continue
        const text = stripComments(read(path))
        const selector = /\bselector\s*:\s*'([^']+)'/.exec(text)?.[1]
        const klass = /\bexport\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(text)?.[1]
        if (selector && klass) index[selector] = { klass, path }
    }
    return index
}

/**
 * Templates that a component in another plugin renders, resolved from the `static template` that
 * the consumer copies. Returns [{ consumer, owner, template }] so the reason is auditable: a card
 * that only checks the pug would silently stop covering the day the consumer moves.
 */
function crossModuleTemplates () {
    const found = []
    for (const plugin of FOREIGN_PLUGINS) {
        for (const path of walk(`${plugin}/src`)) {
            if (!path.endsWith('.ts')) continue
            const text = stripComments(read(path))
            for (const match of text.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.\s*template\b/g)) {
                const owner = match[1]
                if (found.some(entry => entry.owner === owner && entry.consumer === path)) continue
                // Resolve the owner class to the static template it exposes.
                let template = null
                for (const candidate of walk('tabby-terminal/src')) {
                    if (!candidate.endsWith('.ts')) continue
                    const source = stripComments(read(candidate))
                    if (!new RegExp(`\\bclass\\s+${owner}\\b`).test(source)) continue
                    const required = new RegExp(`${owner}[\\s\\S]{0,4000}?static\\s+template[^=]*=\\s*require\\('([^']+\\.pug)'\\)`).exec(source)?.[1]
                    if (required) {
                        template = join(dirname(candidate), required).split(sep).join('/')
                    }
                }
                found.push({ consumer: path, owner, template })
            }
        }
    }
    return found
}

/* --------------------------------------------------------------------- the checker */

/**
 * The invariant: for every template a foreign module renders, each custom selector it uses must be
 * declared AND exported by the owning module. Declared-only is the shipped defect; exported-only is
 * impossible and would also be red here. An unknown selector (not a component of the owner at all)
 * is reported too, so a typo cannot pass as "someone else's element".
 */
function checkTemplateScope ({ moduleSource, templates, selectorMap }) {
    const declared = moduleEntries(moduleSource, 'declarations')
    const exported = moduleEntries(moduleSource, 'exports')
    const declaredSet = new Set(declared)
    const exportedSet = new Set(exported)

    const duplicates = declared.filter((entry, position) => declared.indexOf(entry) !== position)
    const used = []
    for (const { template, text } of templates) {
        for (const selector of customSelectors(text)) used.push({ selector, template })
    }

    const unknown = used.filter(({ selector }) => !selectorMap[selector])
    const undeclared = used
        .filter(({ selector }) => selectorMap[selector])
        .filter(({ selector }) => !declaredSet.has(selectorMap[selector].klass))
    const unexported = used
        .filter(({ selector }) => selectorMap[selector])
        .filter(({ selector }) => !exportedSet.has(selectorMap[selector].klass))

    return { used, declared, exported, duplicates, unknown, undeclared, unexported }
}

const describe = entries => entries
    .map(({ selector, template }) => `${selector} (${template})`)
    .join(', ')

const MODULE_PATH = 'tabby-terminal/src/index.ts'
const moduleSource = read(MODULE_PATH)
const selectorMap = selectorIndex('tabby-terminal')
const crossModule = crossModuleTemplates()
// Five plugins render the tabby-terminal tab template (local, serial, ssh, telnet, web-demo); the
// same .pug appears once per consumer, so dedupe by path or every failure is reported N times.
const templates = [...new Set(crossModule.filter(entry => entry.template).map(entry => entry.template))]
    .map(template => ({ template, text: read(template) }))

/* ------------------------------------------------------------------------- tests */

test('the premise still holds: a foreign module renders a tabby-terminal template', () => {
    assert.ok(crossModule.length > 0,
        'no component outside tabby-terminal renders a tabby-terminal template — this check would be vacuous')
    assert.ok(templates.length > 0,
        `none of the foreign template consumers resolves to a .pug: ${JSON.stringify(crossModule)}`)
    // The consumer's module must import the owning plugin, otherwise a missing export would be the
    // least of the problems and this whole file would be testing the wrong seam.
    for (const { consumer } of crossModule) {
        const owner = consumer.split('/')[0]
        const modulePath = `${owner}/src/index.ts`
        assert.match(stripComments(read(modulePath)),
            /imports\s*:\s*\[[\s\S]*?TabbyTerminalModule/,
            `${modulePath} does not import TabbyTerminalModule`)
    }
})

test('every custom selector in a cross-module template is declared and exported', () => {
    const result = checkTemplateScope({ moduleSource, templates, selectorMap })

    // Non-vacuity: the bar and the search panel are the two custom elements in that template, and
    // both resolve to a tabby-terminal component. An empty template would pass every check below.
    const selectors = new Set(result.used.map(entry => entry.selector))
    assert.ok(selectors.has('smartssh-bar'), 'smartssh-bar is not in the cross-module template any more')
    assert.ok(selectors.has('search-panel'), 'search-panel is not in the cross-module template any more')

    assert.deepEqual(result.unknown.map(entry => entry.selector), [],
        `selector(s) that no tabby-terminal component declares: ${describe(result.unknown)}`)
    assert.deepEqual(result.undeclared.map(entry => entry.selector), [],
        `selector(s) missing from TerminalModule.declarations: ${describe(result.undeclared)}`)
    assert.deepEqual(result.unexported.map(entry => entry.selector), [],
        `selector(s) missing from TerminalModule.exports — an Angular template rendered by another ` +
        `module cannot instantiate them, so they stay inert hosts: ${describe(result.unexported)}`)
})

test('TerminalModule declares each component exactly once', () => {
    const result = checkTemplateScope({ moduleSource, templates, selectorMap })
    assert.deepEqual(result.duplicates, [], `duplicate declaration(s): ${result.duplicates.join(', ')}`)

    // Reverse mutant: the shipped file had SmartSSHBarComponent twice, so a duplicate must be red.
    const doubled = moduleEntries(moduleSource, 'declarations')
    const mutated = withArray(moduleSource, 'declarations', [...doubled, 'SmartSSHBarComponent'])
    const mutatedResult = checkTemplateScope({ moduleSource: mutated, templates, selectorMap })
    assert.deepEqual(mutatedResult.duplicates, ['SmartSSHBarComponent'])
})

test('the export check goes red when the export is removed (the shipped defect)', () => {
    // Reverse mutant 1: declared but not exported — exactly v1.0.249..22d60a0.
    const exported = moduleEntries(moduleSource, 'exports')
    const withoutBar = withArray(moduleSource, 'exports', exported.filter(entry => entry !== 'SmartSSHBarComponent'))
    assert.notEqual(withoutBar, moduleSource)
    const noExport = checkTemplateScope({ moduleSource: withoutBar, templates, selectorMap })
    assert.deepEqual(noExport.unexported.map(entry => entry.selector), ['smartssh-bar'])

    // Reverse mutant 2: not declared at all — the other half of the same contract.
    const declared = moduleEntries(moduleSource, 'declarations')
    const withoutDeclaration = withArray(moduleSource, 'declarations', declared.filter(entry => entry !== 'SmartSSHBarComponent'))
    const noDeclaration = checkTemplateScope({ moduleSource: withoutDeclaration, templates, selectorMap })
    assert.deepEqual(noDeclaration.undeclared.map(entry => entry.selector), ['smartssh-bar'])
})

test('the bar stays in the template with both action bindings', () => {
    const pug = templates.map(entry => entry.text).join('\n')
    const line = /^smartssh-bar\([^\r\n]*$/m.exec(pug)?.[0] ?? ''
    assert.match(line, /\[model\]\s*=\s*'smartsshProposal'/, 'the bar lost its model binding')
    assert.match(line, /\(approve\)\s*=\s*'approveSmartSSH\(\)'/, 'the bar lost its approve binding')
    assert.match(line, /\(reject\)\s*=\s*'rejectSmartSSH\(\)'/, 'the bar lost its reject binding')

    // Reverse mutant: v1.0.249 shipped without either binding, so a click could never dispatch.
    const bare = 'smartssh-bar(*ngIf=\'smartsshProposal\', [model]=\'smartsshProposal\')'
    assert.doesNotMatch(bare, /\(approve\)/, 'a binding-less bar must not satisfy this assertion')
})
