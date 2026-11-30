// contract: v60
// titlebarDblclick.mjs — when a double click on the title strip toggles maximise/restore.
//
// UAT v1.0.256 B5: a real OS-level double click on the title bar left the window at 699x520. Two
// causes, and both are handled here:
//
//  1. The strip is `-webkit-app-region: drag`. On Windows that region is the OS caption: the
//     renderer never sees a `dblclick` there, and a frameless window in measurement mode is created
//     with `maximizable: false` (SMARTSSH_MEASURE forces a fixed geometry), so the OS has nothing
//     to maximise *to*. The window.ts hook answers WM_NCLBUTTONDBLCLK in the main process instead.
//  2. A double click that ends a drag must never resize the window, so the decision is a pure
//     function with an explicit `dragging` input rather than an `if` buried in a handler.
//
// The renderer keeps its own binding for the strips that are *not* drag regions (the tab bar on
// Windows lives inside the same row); both go through this one decision.

/** Surfaces a double click may act on, and the window controls that sit inside them. */
export const DBLCLICK_SURFACES = Object.freeze(['titlebar', 'tabbar'])

/** Windows message for a double click in the non-client area (a drag region is one). */
export const WM_NCLBUTTONDBLCLK = 0x00a3

/**
 * @param {object} state
 * @param {string} state.surface        'titlebar' | 'tabbar'
 * @param {boolean} [state.dragging]    a window move is in progress
 * @param {boolean} [state.onControl]   the pointer is over minimise/maximise/close or a tab control
 * @param {boolean} [state.maximizable] the window can be maximised at all
 * @param {boolean} [state.maximized]   current state, for the action name
 * @returns {null | 'maximize' | 'restore'}
 */
export function dblclickAction ({ surface, dragging = false, onControl = false, maximizable = true, maximized = false } = {}) {
  if (!DBLCLICK_SURFACES.includes(surface)) return null
  // A double click at the end of a drag is the user parking the window, not resizing it.
  if (dragging === true) return null
  if (onControl === true) return null
  if (maximizable === false) return null
  return maximized === true ? 'restore' : 'maximize'
}

/**
 * One OS message can be delivered twice (the hook runs alongside the default handler). A caption
 * double click is a user gesture at human speed, so a second toggle inside this window is a
 * duplicate, not a second click.
 */
export const DBLCLICK_DEBOUNCE_MS = 250

/**
 * A tiny gate for `dblclickAction` on the main-process side: returns the action to perform, or
 * null when this call is a duplicate of one that just happened.
 * @param {{now: number, lastAt?: number, windowMs?: number}} state
 */
export function takeDblclick ({ now, lastAt = -Infinity, windowMs = DBLCLICK_DEBOUNCE_MS } = {}) {
  if (!Number.isFinite(now)) return { take: false, action: null, lastAt }
  if (Number.isFinite(lastAt) && now - lastAt < windowMs) return { take: false, action: null, lastAt }
  return { take: true, action: 'toggle', lastAt: now }
}

/**
 * Is this element (or an ancestor) a window-drag region? The renderer asks this so a double click
 * on the tab strip does not fight the OS caption handling.
 */
export function isDragElement (node) {
  let current = node
  let depth = 0
  while (current && depth < 8) {
    const declared = current.getAttribute?.('data-app-region')
    // `String('no-drag').includes('drag')` is true, so the value is compared as the keyword it is.
    const style = String(declared ?? current.style?.webkitAppRegion ?? '').trim()
    if (style === 'drag') return true
    current = current.parentElement
    depth++
  }
  return false
}
