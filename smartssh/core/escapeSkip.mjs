// contract: v60
// escapeSkip.mjs — Esc in the terminal is 略過 (skip), but only when a proposal is actually waiting.
//
// UAT v1.0.256 G7 (PM downgraded it to non-core, and is right to): the 略過 *button* passed — the
// command did not run and the relay recorded `user_rejected`. What failed was the hotkey: with the
// cursor in the terminal, Esc did nothing, because the key went to the pty and the bar never heard it.
//
// The risk is real the other way round too: Esc is how a vim user leaves insert mode, so an
// unconditional Esc handler would turn 「離開 insert mode」 into 「拒絕提案」. The rule is therefore
// narrow and explicit:
//
//   * only when the bar is showing a state that actually offers 略過 (proposed / reject control);
//   * only once per proposal (the button and the hotkey share one path, so a held key or a repeated
//     event cannot dispatch twice);
//   * no control, no action: Esc is handed back to the terminal untouched.
export const ESCAPE_KEY = 'Escape'

/**
 * Which bar action Esc means right now, or null when Esc belongs to the terminal.
 * `model.controls` is the same list `barModel()` publishes, so Esc can never offer a control the bar
 * is not showing (the model's rule: a control that does not exist cannot be pressed).
 * @param {{model?: {state?: string, controls?: string[]}}} state
 * @returns {null | 'reject' | 'dismiss'}
 */
export function escapeAction ({ model } = {}) {
  if (!model || typeof model.state !== 'string') return null
  const controls = Array.isArray(model.controls) ? model.controls : []
  // 略過 exists only on `proposed`; that is the one state the hotkey may act in.
  if (model.state === 'proposed' && controls.includes('reject')) return 'reject'
  // A finished bar is a summary: Esc closes it, exactly like 收.
  if (['exited', 'rejected', 'aborted', 'expired'].includes(model.state) && controls.includes('dismiss')) return 'dismiss'
  return null
}

const DEFAULT_HINT = 'Esc＝略過'

/** The bar's hint text, present only when Esc really does something. */
export function escapeHint (model) {
  return escapeAction({ model }) === 'reject' ? DEFAULT_HINT : ''
}

/**
 * The one Esc handler. `reject`/`dismiss` are the very callbacks the buttons use, so the hotkey and
 * the click cannot diverge — and a second Escape for the same proposal is swallowed instead of
 * being dispatched again.
 *
 * @param {object} options
 * @param {() => object|null} options.getModel      reads the live bar model
 * @param {() => void} options.reject               the 略過 button's own path
 * @param {() => void} [options.dismiss]            the 收 button's own path
 * @param {(event: object) => void} [options.onEvent]
 */
export function createEscapeSkip ({ getModel, reject, dismiss, onEvent } = {}) {
  if (typeof getModel !== 'function') throw new Error('createEscapeSkip requires getModel()')
  if (typeof reject !== 'function') throw new Error('createEscapeSkip requires the reject() path')

  let handledFor = null

  function emit (event) {
    try { onEvent?.(event) } catch { /* observers must not break the hotkey */ }
  }

  /**
   * @returns {boolean} true when Esc was consumed (the caller must preventDefault)
   */
  function handle (event) {
    const key = event?.key ?? event?.code
    if (key !== ESCAPE_KEY && event?.code !== 'Escape') return false
    if (event?.defaultPrevented === true || event?.isComposing === true) return false
    let model = null
    try {
      model = getModel()
    } catch {
      return false
    }
    const action = escapeAction({ model })
    if (!action) return false
    // One Escape per (action, proposal): the click path already guards itself, the hotkey has to as
    // well — but 略過 and 收 are two different actions on the same proposal.
    const token = `${action}:${String(model?.proposalId ?? model?.command ?? model?.state)}`
    if (handledFor === token) {
      emit({ type: 'ignored', reason: 'already_handled', action })
      return false
    }
    handledFor = token
    emit({ type: 'escape', action })
    if (action === 'reject') reject()
    else if (action === 'dismiss') dismiss?.()
    return true
  }

  return {
    handle,
    /** The bar can forget a proposal once it leaves the bar. */
    reset () { handledFor = null },
    get handledFor () { return handledFor },
  }
}
