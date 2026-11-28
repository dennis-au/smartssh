// contract: v57
import assert from 'node:assert/strict'
import test from 'node:test'

import { ARMED_TRUST, CHIP_LABELS, trustChip } from './trustChip.mjs'
import { TRUST } from './metrics.mjs'

let passed = 0
let failed = 0
function check (name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

check('every trust level has chip text', () => {
  for (const level of TRUST) assert.equal(typeof CHIP_LABELS[level], 'string')
  assert.deepEqual(Object.keys(CHIP_LABELS).sort(), [...TRUST].sort())
})

check('unarmed always renders the off chip', () => {
  assert.deepEqual(trustChip({ armed: false }), { armed: 'false', trust: 'off', label: '信任：關', armedClass: false })
  // a non-armed live level is still off for the chip: no trusted token means no armed claim
  assert.equal(trustChip({ armed: false, trust: 'watch' }).trust, 'off')
})

check('armed + propose shows propose, not readonly_auto', () => {
  const chip = trustChip({ armed: true, trust: 'propose' })
  assert.equal(chip.armed, 'true')
  assert.equal(chip.trust, 'propose')
  assert.equal(chip.label, '建議 · 已武裝')
  assert.doesNotMatch(chip.label, /唯讀自動/)
})

check('readonly_auto is shown only when the live level is readonly_auto', () => {
  assert.equal(trustChip({ armed: true, trust: 'readonly_auto' }).label, '唯讀自動 · 已武裝')
})

check('an armed claim the live level does not back is refused', () => {
  for (const level of TRUST.filter(x => !ARMED_TRUST.includes(x))) {
    assert.throws(() => trustChip({ armed: true, trust: level }), /live trust level/)
  }
  assert.throws(() => trustChip({ armed: true }), /unknown live trust level/)
  assert.throws(() => trustChip({ armed: true, trust: 'readonly_auto ' }), /unknown live trust level/)
  assert.throws(() => trustChip({}), /armed state/)
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed > 0) process.exit(1)
