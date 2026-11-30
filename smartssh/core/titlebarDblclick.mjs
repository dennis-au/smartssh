// contract: v60
// titlebarDblclick.mjs — when a double click on the title strip toggles maximise/restore.
//
// UAT v1.0.256 B5: a real OS-level double click on the title bar left the window at 699x520. Three
// causes, and all three are handled here:
//
//  1. The strip is `-webkit-app-region: drag`, so the renderer never sees a `dblclick` there — a
//     frameless window in measurement mode is created with `maximizable: false` (SMARTSSH_MEASURE
//     pins a fixed geometry), which also strips WS_MAXIMIZEBOX, so neither Windows nor Chromium has
//     anything to maximise *to*. `titlebarCaption.mjs` owns that decision and the main-process
//     fallback; the measurement mode check is what made the B5 evidence read "broken".
//  2. A double click that ends a drag must never resize the window, so the decision is a pure
//     function with an explicit `dragging` input rather than an `if` buried in a handler.
//  3. Two actors on one gesture cancel each other: on VM 210 Chromium answers a drag-region double
//     click itself (no WM_NCLBUTTONDBLCLK is delivered), so a main-process toggle has to wait and
//     only act when nothing changed — see `captionFallbackAction`.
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
