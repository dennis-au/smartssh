// contract: v57
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createProposalService } from '../app/proposalService.mjs'
import { CHIP_LABELS, trustChip } from '../core/trustChip.mjs'

const read = path => readFileSync(new URL(`../../tabby-terminal/src/${path}`, import.meta.url), 'utf8')
const pug = read('components/baseTerminalTab.component.pug')
const scss = read('components/baseTerminalTab.component.scss')
const component = read('api/baseTerminalTab.component.ts')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')

const chipStart = /^([ \t]*)\.smartssh-trust(?=[(\s]|$)/m
const proposalIf = /\*ngIf\s*=\s*(['"])\s*smartsshProposal\s*\1/
const trustBinding = /\[attr\.data-smartssh-trust\]\s*=\s*'([^']*)'/
const chipText = /^\.smartssh-trust\([\s\S]*?^\)\s*\{\{([^}]*)\}\}/m

export function assertChipOutsideBar (pugText) {
    const chip = chipStart.exec(pugText)
    assert.ok(chip, 'trust chip is missing')
    // A root element cannot be inside the bar or another conditional Pug block.
    assert.equal(chip[1], '', 'trust chip must be outside the bar and at template root')
    const chipBlock = /^\.smartssh-trust[^\r\n]*(?:\r?\n(?:[ \t]+|\))[^\r\n]*)*/m.exec(pugText)[0]
    assert.doesNotMatch(chipBlock, proposalIf, 'trust chip must not be gated by smartsshProposal')
}

/**
 * The chip may not name a trust level of its own: both `data-smartssh-trust` and the visible text
 * must come from the field the component derives from the live service. The old template wrote
 * `readonly_auto` / 「唯讀自動 · 已武裝」 whenever armed, while the app only ever reports `propose`.
 */
export function assertChipTrustDerived (pugText) {
    const chip = chipStart.exec(pugText)
    assert.ok(chip, 'trust chip is missing')
    const binding = trustBinding.exec(pugText)
    assert.ok(binding, 'trust chip does not bind data-smartssh-trust')
    assert.doesNotMatch(binding[1], /readonly_auto/, 'chip trust must not be a hard-coded level')
    assert.match(binding[1], /\bsmartsshTrust\b/, 'chip trust must bind the live-derived field')
    const text = chipText.exec(pugText)?.[1] ?? ''
    assert.ok(text, 'trust chip text binding is missing')
    assert.doesNotMatch(text, /唯讀自動/, 'chip text must not claim 唯讀自動 from a literal')
    assert.match(text, /\bsmartsshTrustLabel\b/, 'chip text must bind the live-derived label')
}

test('trust chip renders without a proposal', () => {
    assert.doesNotThrow(() => assertChipOutsideBar(pug))

    const barAndChip = /(^smartssh-bar[^\r\n]*\r?\n)(\.smartssh-trust\([\s\S]*?^\)[^\r\n]*)/m
    assert.match(pug, barAndChip)
    const nested = pug.replace(barAndChip, (_match, bar, chip) =>
        bar + chip.replace(/^/gm, '    '))
    assert.throws(() => assertChipOutsideBar(nested), /must be outside the bar/)

    const gated = pug.replace('.smartssh-trust(', '.smartssh-trust(\n    *ngIf=\'smartsshProposal\',')
    assert.throws(() => assertChipOutsideBar(gated), /must not be gated/)
})

test('trust chip binds the armed attribute and derives its trust claim from the live field', () => {
    assert.match(pug, /\[attr\.data-smartssh-armed\]\s*=\s*'smartsshArmed\s*\?\s*"true"\s*:\s*"false"'/)
    assert.doesNotThrow(() => assertChipTrustDerived(pug))

    // Reverse mutant: going back to the hard-coded level must turn this red.
    const hardcodedTrust = pug.replace(
        /\[attr\.data-smartssh-trust\]\s*=\s*'[^']*'/,
        `[attr.data-smartssh-trust]='smartsshArmed ? "readonly_auto" : "off"'`)
    assert.notEqual(hardcodedTrust, pug)
    assert.throws(() => assertChipTrustDerived(hardcodedTrust), /hard-coded level/)

    // Reverse mutant: the old literal label must turn this red too.
    const hardcodedLabel = pug.replace(
        /\{\{\s*smartsshTrustLabel\s*\}\}/,
        `{{ smartsshArmed ? '唯讀自動 · 已武裝' : '信任：關' }}`)
    assert.notEqual(hardcodedLabel, pug)
    assert.throws(() => assertChipTrustDerived(hardcodedLabel), /唯讀自動/)
})

test('armed + trust=propose renders an armed chip that never claims readonly_auto', () => {
    // The live pair is the service's own, exactly what the component reads.
    const armed = createProposalService({
        buffer: () => null,
        token: { token: '$ ', tokenTrusted: true },
        intervalMs: 0,
        metrics: false,
    })
    assert.equal(armed.armed(), true)
    assert.equal(armed.trust(), 'propose')
    const chip = trustChip({ armed: armed.armed(), trust: armed.trust() })
    assert.equal(chip.armed, 'true', 'the chip must still say it is armed')
    assert.equal(chip.trust, armed.trust(), 'chip trust must equal the live trust')
    assert.notEqual(chip.trust, 'readonly_auto')
    assert.match(chip.label, /已武裝/)
    assert.doesNotMatch(chip.label, /唯讀自動/)

    // Unarmed: no trusted token, no armed claim, the off wording.
    const unarmed = createProposalService({ buffer: () => null, intervalMs: 0, metrics: false })
    assert.equal(unarmed.armed(), false)
    assert.equal(unarmed.trust(), 'watch')
    const offChip = trustChip({ armed: unarmed.armed(), trust: unarmed.trust() })
    assert.deepEqual([offChip.armed, offChip.trust, offChip.label], ['false', 'off', '信任：關'])

    // readonly_auto text exists, but only a live readonly_auto level may show it.
    const auto = createProposalService({
        buffer: () => null,
        token: { token: '$ ', tokenTrusted: true },
        trust: 'readonly_auto',
        intervalMs: 0,
        metrics: false,
    })
    assert.equal(auto.trust(), 'readonly_auto')
    assert.equal(trustChip({ armed: auto.armed(), trust: auto.trust() }).label, CHIP_LABELS.readonly_auto)

    // An armed chip the live level does not back is refused, never displayed.
    assert.throws(() => trustChip({ armed: true, trust: 'watch' }), /live trust level/)
    assert.throws(() => trustChip({ armed: true, trust: 'off' }), /live trust level/)
    assert.throws(() => trustChip({ armed: true, trust: 'readonly-auto' }), /unknown live trust level/)
    assert.throws(() => trustChip({ armed: 'true' }), /armed state/)
})

test('the component derives the chip fields from the service trust, not from a literal', () => {
    assert.match(component, /import\s*\{\s*trustChip\s*\}\s*from\s*'[^']*\/trustChip\.mjs'/)
    assert.match(component, /this\.smartsshProposalService\?\.trust\(\)/)
    assert.match(component, /this\.smartsshTrust\s*=\s*chip\.trust/)
    assert.match(component, /this\.smartsshTrustLabel\s*=\s*chip\.label/)
    assert.match(component, /this\.smartsshArmed\s*=\s*chip\.armedClass/)
    assert.doesNotMatch(component, /readonly_auto/)
})

test('renderer wires relay work to the token and proposal entry points', () => {
    assert.match(component, /import\s*\{\s*createRelayWork\s*\}\s*from\s*'[^']*\/relayWork\.mjs'/)
    assert.match(component, /import\s*\{\s*promptSample\s*\}\s*from\s*'[^']*\/promptSample\.mjs'/)
    assert.equal([...component.matchAll(/\bcreateRelayWork\s*\(/g)].length, 1)
    assert.match(component, /\bapply:\s*\([^)]*\)\s*=>\s*this\.setSmartSSHProposalToken\s*\(/)
    assert.ok([...component.matchAll(/\bsetSmartSSHProposalToken\s*\(/g)].length >= 2)
    assert.ok([...component.matchAll(/\bproposeSmartSSHCommand\s*\(/g)].length >= 2)
})

test('Enter records a feed and enables prompt sampling in the same branch', () => {
    const sendInput = /^    sendInput\s*\([^\n]*\): void \{([\s\S]*?)^    \}/m.exec(component)?.[1] ?? ''
    const enterBranch = /if\s*\([^\n]*data\.includes\(0x0d\)\s*\|\|\s*data\.includes\(0x0a\)[^\n]*\)\s*\{([^{}]*)\}/.exec(sendInput)?.[1] ?? ''
    assert.match(enterBranch, /this\.smartsshProposalService\.noteFeed\(\)/)
    assert.match(enterBranch, /this\.smartsshFeedSinceSample\s*=\s*true\b/)
})

test('trust chip is out of layout, click-through, and has an armed state', () => {
    const chipStyle = /^    > \.smartssh-trust\s*\{([\s\S]*?)^    \}/m.exec(scss)?.[1] ?? ''
    assert.match(chipStyle, /^ {8}position:\s*absolute;/m)
    assert.match(chipStyle, /^ {8}pointer-events:\s*none;/m)
    assert.match(chipStyle, /^ {8}&\.armed\s*\{/m)
})

test('stopping the proposal service stops the context push and the relay work loop', () => {
    // Contract v59 (t_be4c2c0d): the tab now also pushes its own context, so stopping it must
    // release that subscription and timer before the relay client goes away — the relay work loop
    // stays part of the same teardown.
    assert.match(component,
        /\bstopSmartSSHProposal\s*\(\): void \{\s*this\.smartsshContextUnsubscribe\?\.\(\)[\s\S]{0,400}?this\.smartsshContextPusher\?\.stop\(\)[\s\S]{0,200}?this\.smartsshRelayWork\?\.stop\(\)/)
})
