// contract: v62
// workspaceLayout.mjs — the pure half of the MobaXterm-style workspace.
//
// Two implementation cards own this file, and they own different exports:
//   * t_32adb8a2 (tab bar / split panes / proposal bar / shortcuts) owns ACTIVITY_DOT_TTL_MS,
//     activityDotVisible(), splitPlan(), resizeSplitRatios(), tabCloseTargets() and
//     WORKBENCH_SHORTCUTS;
//   * the window-chrome card owns the sidebar width contract (clampSidebarWidth / sidebarWidth),
//     the session filter and the status-bar sentence.
// Merge by union of exports — do not replace one card's block with the other's.
//
// Everything a layout decision needs is a function here so the contract test exercises the code the
// app actually runs. No Angular, no Electron, no DOM.

/* ---------------------------------------------------------------- activity dot (card D) */

/**
 * How long the tab's activity dot stays lit after the last output burst. The dot is a claim about
 * the recent past, so it has to extinguish itself: `activityDotVisible()` is the decision and the
 * component's setTimeout only re-renders it.
 */
export const ACTIVITY_DOT_TTL_MS = 3000

/**
 * True when a tab produced output within `ttl` of `now`.
 * A tab that never produced output has no dot, and a clock that went backwards cannot keep one lit.
 */
export function activityDotVisible (lastOutputAt, now, ttl = ACTIVITY_DOT_TTL_MS) {
  if (lastOutputAt === null || lastOutputAt === undefined) {
    return false
  }
  const at = Number(lastOutputAt)
  const current = Number(now)
  if (!Number.isFinite(at) || !Number.isFinite(current)) {
    return false
  }
  const age = current - at
  return age >= 0 && age <= ttl
}

/* ---------------------------------------------------------------- split layouts (card E) */

/**
 * A split divider may never eat a pane. The ratio floor is the same number the drag code used
 * before it moved here, so a 4-pane grid cannot collapse one pane to nothing.
 */
export const SPLIT_MIN_RATIO = 0.1

/**
 * The toolbar's 分割 menu in data form.
 *   h2    — two panes separated by a horizontal divider (one above the other, split downward);
 *   v2    — two panes separated by a vertical divider (side by side, split right);
 *   grid4 — 2×2: split right, then split each pane down.
 * `steps[].on === 'active'` splits the focused pane; `'each'` splits every pane that exists when the
 * step starts (so the second step of grid4 turns two columns into four panes).
 */
const SPLIT_PLANS = {
  h2: { panes: 2, steps: [{ direction: 'b', on: 'active' }] },
  v2: { panes: 2, steps: [{ direction: 'r', on: 'active' }] },
  grid4: { panes: 4, steps: [{ direction: 'r', on: 'active' }, { direction: 'b', on: 'each' }] },
}

export const SPLIT_KINDS = Object.freeze(Object.keys(SPLIT_PLANS))

export function splitPlan (kind) {
  const plan = SPLIT_PLANS[kind]
  if (!plan) {
    throw new Error(`unknown split layout: ${kind}`)
  }
  return { panes: plan.panes, steps: plan.steps.map(step => ({ ...step })) }
}

/**
 * Move divider `index` (1-based, between pane index-1 and pane index) by `delta`, a fraction of the
 * container measured in the divider's axis. Both neighbours keep at least SPLIT_MIN_RATIO, the rest
 * of the panes are untouched, and the sum stays 1 so the layout cannot drift.
 *
 * This is the arithmetic the spanner's mouseup used to inline; it lives here so "dragging resizes
 * the panes" is a behaviour a test can run without an Electron window.
 */
export function resizeSplitRatios (ratios, index, delta) {
  const list = Array.isArray(ratios) ? ratios.map(Number) : []
  if (list.length < 2 || !Number.isInteger(index) || index < 1 || index >= list.length) {
    return list
  }
  if (!list.every(Number.isFinite)) {
    return list
  }
  const amount = Number.isFinite(Number(delta)) ? Number(delta) : 0
  const before = list[index - 1]
  const after = list[index]
  const maxUp = after - SPLIT_MIN_RATIO
  const maxDown = before - SPLIT_MIN_RATIO
  const applied = Math.max(-maxDown, Math.min(maxUp, amount))
  list[index - 1] = before + applied
  list[index] = after - applied
  return list
}

/* ---------------------------------------------------------------- tab bar (card D) */

/** The three tab-bar context-menu actions, in menu order. */
export const TAB_MENU_ACTIONS = Object.freeze(['others', 'all', 'split'])
export const TAB_MENU_LABELS = Object.freeze({
  others: '關閉其他',
  all: '關閉全部',
  split: '分割此 tab',
})

/**
 * Which tabs a context-menu action closes. `current` is the tab the menu was opened on, so
 * 關閉其他 can never close the tab the operator right-clicked, and the result is a copy: the caller
 * iterates while `app.tabs` mutates underneath it.
 */
export function tabCloseTargets (tabs, action, current) {
  const list = Array.isArray(tabs) ? tabs : []
  if (action === 'others') {
    return list.filter(tab => tab !== current)
  }
  if (action === 'all') {
    return list.slice()
  }
  return []
}

/* ---------------------------------------------------------------- shortcuts */

/**
 * The workbench's own keys. Ctrl+Shift+W (close tab) and Ctrl+, (settings) already exist in Tabby;
 * they are listed here so one table names every shortcut the workbench promises and the binding
 * test can prove each one is really bound in configDefaults.
 */
export const WORKBENCH_SHORTCUTS = Object.freeze({
  'new-tab': Object.freeze(['Ctrl-Shift-T']),
  'close-tab': Object.freeze(['Ctrl-Shift-W']),
  'split-tab': Object.freeze(['Ctrl-Shift-D']),
  'settings': Object.freeze(['Ctrl-,']),
  'skip-proposal': Object.freeze(['Esc']),
})

/** macOS spells the same bindings with ⌘ where Windows/Linux use Ctrl. */
export const WORKBENCH_SHORTCUTS_MACOS = Object.freeze({
  'new-tab': Object.freeze(['⌘-T']),
  'close-tab': Object.freeze(['⌘-W']),
  'split-tab': Object.freeze(['⌘-Shift-D']),
  'settings': Object.freeze(['⌘-,']),
  'skip-proposal': Object.freeze(['Esc']),
})
