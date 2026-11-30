// contract: v60
// titlebarCaption.mjs — who may act on a caption double click, and when.
//
// B5 (t_9dfdf86f). A real OS double click on the app's `-webkit-app-region: drag` title strip is
// handled by Chromium itself: on VM 210 a bare Electron 43 window with the same options
// (frame:false, titleBarStyle:'hidden', maximizable:true) maximised on a real double click without
// ever delivering WM_NCLBUTTONDBLCLK to the app, and the same window created with maximizable:false
// (SMARTSSH_MEASURE) had no WS_MAXIMIZEBOX at all and could not maximise by any route.
//
// That leaves the main-process hook with exactly one honest job: a fallback for a caption double
// click that nothing else answered. v1.0.256 toggled the window from inside the message, so Chromium
// then toggled it back — net zero, which is why a posted WM_NCLBUTTONDBLCLK "did nothing".
//
// Three rules, each pinned by smartssh/verify/titlebar-dblclick.test.mjs:
//   shouldArmCaptionHook  — Windows, frameless, maximisable; never a measurement window;
//   captionFallbackAction — act only when the maximised state did not change;
//   createCaptionArmer    — one hook per window (two handlers would toggle twice).

/**
 * How long to wait before deciding the native path did nothing. Long enough for the message to be
 * dispatched and for Chromium's own handler to run, short enough to feel like the same gesture.
 */
export const CAPTION_FALLBACK_DELAY_MS = 250

/**
 * @param {object} options
 * @param {string} options.platform       process.platform
 * @param {boolean} [options.frame]       BrowserWindow frame option
 * @param {boolean} [options.maximizable] BrowserWindow maximizable option (undefined means true)
 * @returns {boolean}
 */
export function shouldArmCaptionHook ({ platform, frame, maximizable } = {}) {
  if (platform !== 'win32') return false
  // A native frame already gives Windows its own caption handling; a second actor would fight it.
  if (frame !== false) return false
  // SMARTSSH_MEASURE pins the geometry with maximizable:false: there is nothing to maximise to.
  return maximizable !== false
}

/**
 * The decision the fallback makes *after* the message has been dispatched.
 *
 * `beforeMaximized` is the state the message arrived in, `afterMaximized` the state now. If they
 * differ, something else (Chromium's drag-region handling, or Windows) already answered the gesture
 * and acting again would cancel it out — the exact defect v1.0.256 shipped.
 *
 * @param {object} state
 * @param {boolean} state.beforeMaximized
 * @param {boolean} state.afterMaximized
 * @param {boolean} [state.maximizable]
 * @returns {null | 'maximize' | 'restore'}
 */
export function captionFallbackAction ({ beforeMaximized, afterMaximized, maximizable = true } = {}) {
  if (maximizable === false) return null
  if (beforeMaximized !== afterMaximized) return null
  return afterMaximized === true ? 'restore' : 'maximize'
}

/**
 * One hook per window. `arm()` is idempotent — a second call reports `installed:false` instead of
 * installing a second handler — and a throwing install leaves the armer unarmed so a later
 * `show`/`ready-to-show` can retry (an HWND that did not exist yet is the usual reason).
 */
export function createCaptionArmer () {
  let armed = false
  return {
    get armed () { return armed },
    arm (install) {
      if (armed) return { armed: true, installed: false }
      install()
      armed = true
      return { armed: true, installed: true }
    },
    reset () { armed = false },
  }
}
