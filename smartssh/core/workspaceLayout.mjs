// contract: v62
// workspaceLayout.mjs — the MobaXterm-style workspace's pure half.
//
// Two implementation cards own this file and they own different exports:
//   * the window chrome (t_18685c76): sidebar width contract, session search/grouping,
//     sessionEndpoint, statusModel, the proposal-history ring;
//   * the interaction layer (t_32adb8a2): ACTIVITY_DOT_TTL_MS/activityDotVisible, splitPlan /
//     SPLIT_MIN_RATIO / resizeSplitRatios, TAB_MENU_* / tabCloseTargets, WORKBENCH_SHORTCUTS.
//
// Everything a layout decision needs is a function here so the contract test exercises the code the
// app actually runs: the sidebar width contract (260 default, 200–400 drag, 0 collapsed), the
// session search + folder grouping, the 3s activity dot, the split plans, the 20-entry proposal
// history and the status-bar sentence. No Angular, no Electron, no DOM.

export const SIDEBAR_DEFAULT = 260
export const SIDEBAR_MIN = 200
export const SIDEBAR_MAX = 400
export const ACTIVITY_DOT_TTL_MS = 3000
export const PROPOSAL_HISTORY_CAP = 20
export const STATUS_MID_MAX = 40

/**
 * A drag can hand over anything: pixels, NaN from an unparsed style, a rounded string. The sidebar
 * stays inside 200–400 and an unset value means "use the design default".
 */
export function clampSidebarWidth (px) {
  if (px === '' || px === null || px === undefined) {
    return SIDEBAR_DEFAULT
  }
  const n = typeof px === 'number' ? px : Number(px)
  if (!Number.isFinite(n)) {
    return SIDEBAR_DEFAULT
  }
  if (n < SIDEBAR_MIN) {
    return SIDEBAR_MIN
  }
  if (n > SIDEBAR_MAX) {
    return SIDEBAR_MAX
  }
  return Math.round(n)
}

/** Width actually rendered: collapsing is a real 0, not a hidden 260. */
export function sidebarWidth ({ width = SIDEBAR_DEFAULT, collapsed = false } = {}) {
  return collapsed ? 0 : clampSidebarWidth(width)
}

/** A drag is relative to where it started; the clamp is applied once, to the result. */
export function resizeSidebarWidth (startWidth, deltaX) {
  const start = Number.isFinite(Number(startWidth)) ? Number(startWidth) : SIDEBAR_DEFAULT
  const delta = Number.isFinite(Number(deltaX)) ? Number(deltaX) : 0
  return clampSidebarWidth(start + delta)
}

export function toggleSidebarCollapsed (collapsed) {
  return !collapsed
}

export const EMPTY_SESSIONS = Object.freeze({
  title: '未有連線',
  hint: '按「新連線」開始',
})

/** The folder/label the sidebar uses for a shell on this machine. */
export const LOCAL_HOST = '本機'

/**
 * The `user@host` a tab actually points at.
 *
 * A tab opened from a profile is always wrapped in a `SplitTabComponent` (`AppService.openNewTab`
 * does the wrapping, and multi-pane splits nest further), so the profile carrying `options.host`
 * lives on a *child* tab, never on the wrapper. Reading `tab.profile.options.host` therefore
 * reported every SSH session as a local shell — the sidebar said `本機`, the SSH/SFTP panel never
 * appeared and a host search matched nothing. Walk the split tree instead.
 */
export function sessionEndpoint (tab) {
  const seen = new Set()
  const walk = node => {
    if (!node || typeof node !== 'object' || seen.has(node)) {
      return null
    }
    seen.add(node)
    const options = node.session?.profile?.options ?? node.profile?.options
    if (options && typeof options.host === 'string' && options.host.trim()) {
      return {
        user: typeof options.user === 'string' ? options.user.trim() : '',
        host: options.host.trim(),
      }
    }
    let children = null
    try {
      children = typeof node.getAllTabs === 'function' ? node.getAllTabs() : null
    } catch {
      children = null
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        const hit = walk(child)
        if (hit) {
          return hit
        }
      }
    }
    return null
  }
  return walk(tab) ?? { user: '', host: LOCAL_HOST }
}

/** The secondary line of a sidebar session; a tab without a remote profile is this machine. */
export function sessionHost (tab) {
  return sessionEndpoint(tab).host
}

/**
 * The tab that actually owns the live session, seen through the split wrapper.
 *
 * `app.tabs` only ever holds `SplitTabComponent` wrappers (AppService.wrapAndAddTab), and the
 * wrapper publishes none of the per-session members: no `binaryOutput$`, no `sessionChanged$`, no
 * `smartsshConnection`. Reading them off the wrapper therefore reported "offline"/"unarmed" and
 * never lit the activity dot even though the leaf terminal was streaming and relayed. Walk to the
 * leaf that owns the session instead — the wrapper's `getAllTabs()` already flattens nesting — and
 * prefer the focused pane so a split reports the pane the operator is typing in.
 */
export function resolveSessionTab (tab) {
  const seen = new Set()
  let node = tab
  while (node && typeof node === 'object' && !seen.has(node)) {
    seen.add(node)
    let children = null
    try {
      children = typeof node.getAllTabs === 'function' ? node.getAllTabs() : null
    } catch {
      children = null
    }
    if (!Array.isArray(children) || children.length === 0) {
      return node
    }
    let next = null
    try {
      next = node.focusedTab ?? null
    } catch {
      next = null
    }
    node = next && children.includes(next) ? next : children[0]
  }
  return null
}


/**
 * Instant filter over the session tree. Name and host are both searched (an operator looking for
 * `10.0.0.11` should not have to know which field held it), case-insensitively, and the input array
 * is never mutated — the tree keeps its stable identity while the filter changes.
 */
export function filterSessions (items, query) {
  const list = Array.isArray(items) ? items : []
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) {
    return list.slice()
  }
  return list.filter(item => {
    const name = String(item?.name ?? '').toLowerCase()
    const host = String(item?.host ?? '').toLowerCase()
    return name.includes(q) || host.includes(q)
  })
}

/**
 * Folders keep their first-seen order so the tree does not jump while the operator types. A session
 * with no folder lands in the default group instead of a nameless heading.
 */
export function groupSessions (items, { defaultFolder = '連線' } = {}) {
  const groups = []
  const byName = new Map()
  for (const item of Array.isArray(items) ? items : []) {
    const folder = String(item?.folder || defaultFolder)
    if (!byName.has(folder)) {
      const group = { folder, children: [] }
      byName.set(folder, group)
      groups.push(group)
    }
    byName.get(folder).children.push(item)
  }
  return groups
}

/** A dot that stays lit 3s after the last output, and never for a tab that has produced none. */
export function activityDotVisible (lastOutputAt, now, ttl = ACTIVITY_DOT_TTL_MS) {
  if (lastOutputAt === null || lastOutputAt === undefined) {
    return false
  }
  const at = Number(lastOutputAt)
  const at2 = Number(now)
  if (!Number.isFinite(at) || !Number.isFinite(at2)) {
    return false
  }
  const age = at2 - at
  return age >= 0 && age <= ttl
}

const SPLIT_PLANS = {
  h2: { panes: 2, steps: [{ direction: 'b', on: 'active' }] },
  v2: { panes: 2, steps: [{ direction: 'r', on: 'active' }] },
  grid4: { panes: 4, steps: [{ direction: 'r', on: 'active' }, { direction: 'b', on: 'each' }] },
}

/** The toolbar's 分割 menu in data form: 2 橫 (stacked), 2 直 (side by side), 4 格. */
export function splitPlan (kind) {
  const plan = SPLIT_PLANS[kind]
  if (!plan) {
    throw new Error(`unknown split layout: ${kind}`)
  }
  return { panes: plan.panes, steps: plan.steps.map(step => ({ ...step })) }
}

/* ---------------------------------------------------------------- split layouts (card E) */

/**
 * A split divider may never eat a pane. The ratio floor is the same number the drag code used
 * before it moved here, so a 4-pane grid cannot collapse one pane to nothing.
 */
export const SPLIT_MIN_RATIO = 0.1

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


/**
 * Newest-first ring of proposals. Re-sending an id updates it in place (the bar re-publishes on
 * every state change), and the cap drops the oldest entry, so "最近的 20 個" is literally the list.
 */
export function pushProposalHistory (list, item, cap = PROPOSAL_HISTORY_CAP) {
  const current = Array.isArray(list) ? list.slice() : []
  if (!item || !item.id) {
    return current
  }
  const at = current.findIndex(entry => entry.id === item.id)
  if (at !== -1) {
    current[at] = { ...current[at], ...item }
  } else {
    current.push({ ...item })
  }
  while (current.length > cap) {
    current.shift()
  }
  return current
}

export function proposalHistorySummary (list) {
  const entries = Array.isArray(list) ? list : []
  const summary = { total: entries.length, executed: 0, dismissed: 0, pending: 0 }
  for (const entry of entries) {
    if (entry.terminal === 'executed' || entry.state === 'executed') {
      summary.executed++
    } else if (entry.terminal === 'dismissed' || entry.state === 'dismissed') {
      summary.dismissed++
    } else {
      summary.pending++
    }
  }
  return summary
}

function shorten (text, max) {
  const s = String(text ?? '')
  if (s.length <= max) {
    return s
  }
  return `${s.slice(0, max - 1)}…`
}

/**
 * The 24px status bar's three fields. One function owns the wording so the bar, a test and a
 * screenshot cannot disagree: left is `user@host · 12ms` (latency omitted when unknown), middle is
 * the relay URL (shortened, full text kept for the hover title), right is `v1.0.257 · 已武裝`.
 */
export function statusModel ({ user, host, latencyMs, relayUrl, relayState, version, armed } = {}) {
  const who = [user, host].filter(Boolean).join('@')
  const latency = Number.isFinite(Number(latencyMs)) && latencyMs !== null && latencyMs !== undefined
    ? `${Math.round(Number(latencyMs))}ms`
    : ''
  const left = [who, latency].filter(Boolean).join(' · ')

  const url = relayUrl ? String(relayUrl) : ''
  // F1: the middle field names the relay the window is USING, and while a save is being applied it
  // says so — a bare (old) URL beside a green chip was the visible half of the defect.
  const suffix = relayState === 'connecting' ? '（重連中）'
    : relayState === 'error' ? '（連線失敗）'
      : ''
  const mid = url ? `${url}${suffix}` : (relayState === 'connecting' ? 'relay 重連中…' : 'relay 未連線')
  const midShort = url ? shorten(mid, STATUS_MID_MAX) : mid

  const ver = version ? `v${String(version).replace(/^v/, '')}` : ''
  const right = [ver, armed ? '已武裝' : '未武裝'].filter(Boolean).join(' · ')

  return { left, mid: midShort, midFull: mid, midShort, right, armed: !!armed }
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
