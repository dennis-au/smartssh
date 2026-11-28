// contract: v57
// trustChip.mjs — the one place the ARMED chip's trust claim is derived.
//
// The chip used to hard-code `data-smartssh-trust="readonly_auto"` and the text
// 「唯讀自動 · 已武裝」 whenever the tab was armed, while the app never leaves trust `propose`
// (smartssh/app/proposalService.mjs only ever produces 'propose' armed / 'watch' unarmed).
// The chip therefore claimed a higher trust level than the app had: an operator reads
// 唯讀自動 as "readonly commands run by themselves" while every proposal still waits for a
// human Enter with autoRun off.
//
// The fix is structural, not cosmetic: the chip renders the live level the service reports,
// and an armed claim the live level does not back is refused here instead of being displayed.
import { TRUST } from './metrics.mjs'

/** The trust levels that can honestly carry the armed marker. */
export const ARMED_TRUST = Object.freeze(['propose', 'readonly_auto'])

/**
 * Chip text per level. `off`/`watch` are the same fact for the chip ("this host is not
 * armed"), so they share the unarmed wording; `readonly_auto` keeps its own text — the point
 * is that the text can only appear when the live level really is `readonly_auto`.
 */
export const CHIP_LABELS = Object.freeze({
  off: '信任：關',
  watch: '信任：關',
  propose: '建議 · 已武裝',
  readonly_auto: '唯讀自動 · 已武裝',
})

/**
 * Map the live (armed, trust) pair onto the chip's attributes and text.
 * @param {{armed: boolean, trust?: string}} state  live values, e.g. from proposalService.armed()/trust()
 * @returns {{armed: 'true'|'false', trust: string, label: string, armedClass: boolean}}
 */
export function trustChip (state = {}) {
  const { armed, trust } = state
  if (typeof armed !== 'boolean') {
    throw new Error('trustChip requires the live armed state (armed must be a boolean)')
  }
  if (!armed) {
    return { armed: 'false', trust: 'off', label: CHIP_LABELS.off, armedClass: false }
  }
  if (typeof trust !== 'string' || !TRUST.includes(trust)) {
    throw new Error(`trustChip: unknown live trust level: ${String(trust)}`)
  }
  if (!ARMED_TRUST.includes(trust)) {
    throw new Error(`trustChip: an armed chip cannot claim trust=${trust}; the armed chip must show the live trust level`)
  }
  return { armed: 'true', trust, label: CHIP_LABELS[trust], armedClass: true }
}
