// contract: v61
// workspaceLayout.mjs — the MobaXterm-style workspace's pure half (card t_275502a5).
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
export function statusModel ({ user, host, latencyMs, relayUrl, version, armed } = {}) {
  const who = [user, host].filter(Boolean).join('@')
  const latency = Number.isFinite(Number(latencyMs)) && latencyMs !== null && latencyMs !== undefined
    ? `${Math.round(Number(latencyMs))}ms`
    : ''
  const left = [who, latency].filter(Boolean).join(' · ')

  const url = relayUrl ? String(relayUrl) : ''
  const mid = url || 'relay 未連線'
  const midShort = url ? shorten(url, STATUS_MID_MAX) : mid

  const ver = version ? `v${String(version).replace(/^v/, '')}` : ''
  const right = [ver, armed ? '已武裝' : '未武裝'].filter(Boolean).join(' · ')

  return { left, mid: midShort, midFull: mid, midShort, right, armed: !!armed }
}
