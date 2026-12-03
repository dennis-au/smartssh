// contract: v57
// proposalService.mjs — the single producer of bar state.
//
// The bar's template only renders what `barModel()` allows, but until now nothing ever produced a
// model, so `smartsshProposal` stayed null forever and the feature was dead in the shipped exe.
// This module is the missing producer: terminal buffer -> gate -> settler -> bar model.
//
// Design rules (deliberate, not incidental):
//  * No Angular, no Electron, no xterm import. The buffer, the token source, the clock, the timer
//    and the measurement provider are all injected, so the exact code that runs in the app also
//    runs under `node --test` headless.
//  * No hand-written state machine. Every state name comes from `stateFor(event)`; every user
//    action goes through `transition(state, action, ctx)`; every entry is checked by `mayEnter`.
//    If barModel refuses a move, the move does not happen — it throws, loudly.
//  * Fail-closed. A missing/blank/untrusted token, an alt screen, a selection, a scrolled
//    viewport, typed text after the cursor, or output still in flight all block `proposed`.
//    autoRun defaults to 'off'; nothing here may turn it on.
//  * The emitted model is validated by `barModel()` before it is published, so a model that the
//    DOM contract would reject can never reach the bar.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isAtPrompt, GATE } from '../core/gate.mjs'
import { createSettler } from '../core/settle.mjs'
import { STATES, stateFor, transition, mayEnter, barModel, elementPolicy, statusLine as barStatusLine } from '../core/barModel.mjs'
import { tailIsHintFromSnapshot } from '../core/tailhint.mjs'
import { writeMetrics } from '../core/metricsWriter.mjs'
import { CASE_IDS } from '../core/metrics.mjs'
import { isMeasureEnabled, metricsBaseDir, resolveMetricsPath } from './metricsPath.mjs'
import { parseBuildInfo, formatVersion } from '../core/buildinfo.mjs'
import { isValidSha256, readExeSha } from './exeSha.mjs'
import { pushProposalHistory, PROPOSAL_HISTORY_CAP } from '../core/workspaceLayout.mjs'

/**
 * The workspace toolbar's 「提案歷史」 drawer (card t_275502a5) reads this ring: the last
 * PROPOSAL_HISTORY_CAP proposals with their terminal outcome. It is UI state only — nothing about the
 * relay contract or the approval state machine depends on it, and a broken reader cannot affect the
 * service because `getProposalHistory()` returns copies.
 */
let PROPOSAL_HISTORY = []

const HISTORY_LABELS = {
  executed: '已執行',
  dismissed: '已略過',
  proposed: '待批准',
  counting: '待批准',
  executing: '執行中',
  settling: '執行中',
  offline: '離線',
  rejected: '已拒絕',
  hidden: '已收起',
}

/** @returns {Array<{id: string, command: string, risk: string, state: string, terminal: string, at: number, label: string}>} */
export function getProposalHistory () {
  return PROPOSAL_HISTORY.map(entry => ({ ...entry }))
}

/** Test seam: the ring is module-level so every service in one process shares the drawer. */
export function resetProposalHistory () {
  PROPOSAL_HISTORY = []
}

export const VIEWPORT_TOLERANCE_CSS = 2
export const DEFAULT_INTERVAL_MS = 120
export const DEFAULT_QUIET_MS = 150
/**
 * How often the live capture may rewrite `data/metrics.json` when nothing changed.
 * Capture runs on every poll (the numbers may change under it); disk does not.
 */
export const DEFAULT_METRICS_WRITE_MS = 1000
/** A proposal nobody answers stops being actionable; the bar then offers dismiss/ask_again. */
export const DEFAULT_EXPIRE_MS = 30_000
export const DEFAULT_BUILDINFO_PATHS = ['extras/smartssh-buildinfo.json', 'data/smartssh-buildinfo.json']

const LIVE_STATES = ['proposed', 'counting', 'executing', 'settling']
const EXIT_CODE_RE = /exit(?:ed)?(?: with)?(?: (?:code|status))?[ :=]*(-?\d+)\b/i

/**
 * The three window geometries of the UI measurement contract (designer v27 / metrics.mjs).
 * These are declared case geometries, not measurements. Only a complete runtime viewport for
 * the matching window can replace the declared geometry.
 */
export const CASE_SPEC = {
  '683x512': {
    window: { wCss: 683, hCss: 512, dpr: 1.5 },
    dockMode: 'rail',
    theme: 'dark',
    chrome: { titlebar: 0, tabs: 28, statusbar: 0 },
    viewport: { heightPx: 147, rows: 7, cols: 78, cellHeightPx: 21 },
    panes: [{ id: 'only', heightPx: 183, compact: false, barMinHeightPx: 76 }],
    trustWhere: 'tab',
  },
  '911x512': {
    window: { wCss: 911, hCss: 512, dpr: 1.5 },
    dockMode: 'rail',
    theme: 'light',
    chrome: { titlebar: 0, tabs: 28, statusbar: 0 },
    viewport: { heightPx: 147, rows: 7, cols: 78, cellHeightPx: 21 },
    panes: [{ id: 'only', heightPx: 183, compact: false, barMinHeightPx: 76 }],
    trustWhere: 'tab',
  },
  '900-high-split': {
    window: { wCss: 1280, hCss: 900, dpr: 1 },
    dockMode: 'full',
    theme: 'dark',
    chrome: { titlebar: 0, tabs: 38, statusbar: 26 },
    viewport: { heightPx: 380, rows: 18, cols: 150, cellHeightPx: 21 },
    panes: [
      { id: 'top', heightPx: 450, compact: false, barMinHeightPx: 92 },
      { id: 'bottom', heightPx: 300, compact: true, barMinHeightPx: 76 },
    ],
    trustWhere: 'statusbar',
  },
}

const isStr = v => typeof v === 'string' && v.length > 0

/**
 * Judge the runtime viewport the host hands over.
 * A case counts as measured only when the numbers describe a real window AND that window is this
 * case; otherwise the honest answer is "declared from CASE_SPEC", never a fabricated measured:true.
 * @returns {{ok: boolean, note: string}}
 */
export function verdictForViewport (caseId, viewport, spec = CASE_SPEC[caseId]) {
  if (!viewport || typeof viewport !== 'object') return { ok: false, note: 'no runtime viewport was supplied' }
  const problems = []
  if (!(Number.isFinite(viewport.wCss) && viewport.wCss > 0)) problems.push('wCss')
  if (!(Number.isFinite(viewport.hCss) && viewport.hCss > 0)) problems.push('hCss')
  if (!(Number.isFinite(viewport.devicePixelRatio) && viewport.devicePixelRatio > 0)) problems.push('devicePixelRatio')
  if (!(Number.isInteger(viewport.rows) && viewport.rows >= 1 && viewport.rows <= 200)) problems.push('rows')
  if (!(Number.isInteger(viewport.cols) && viewport.cols >= 1)) problems.push('cols')
  if (!(Number.isFinite(viewport.heightPx) && viewport.heightPx > 0)) problems.push('heightPx')
  if (!(Number.isFinite(viewport.cellHeightPx) && viewport.cellHeightPx > 0)) problems.push('cellHeightPx')
  if (problems.length) return { ok: false, note: `runtime viewport is incomplete: ${problems.join(', ')}` }
  if (Math.abs(viewport.wCss - spec.window.wCss) > VIEWPORT_TOLERANCE_CSS ||
      Math.abs(viewport.hCss - spec.window.hCss) > VIEWPORT_TOLERANCE_CSS) {
    return {
      ok: false,
      note: `runtime window ${viewport.wCss}x${viewport.hCss} is not case ${caseId} ` +
        `(${spec.window.wCss}x${spec.window.hCss} +/-${VIEWPORT_TOLERANCE_CSS})`,
    }
  }
  return { ok: true, note: '' }
}

/**
 * Build one measurement case for metricsWriter/`metrics-check.mjs`.
 * Geometry comes entirely from either a valid runtime viewport or the declared case spec.
 * Armed comes from the live token state; an unarmed run records `armed: false` plus the gate
 * reason that explains it.
 * @param {string} caseId
 * @param {object} [reading]
 */
export function buildMeasurement (caseId, reading = {}) {
  const spec = CASE_SPEC[caseId]
  if (!spec) throw new Error(`unknown case id: ${String(caseId)}`)
  const { armed } = reading
  if (typeof armed !== 'boolean') {
    throw new Error('buildMeasurement requires the live armed state (reading.armed must be a boolean); armed is never assumed')
  }
  if (!armed && !isStr(reading.gateReason)) {
    throw new Error('an unarmed measurement must carry reading.gateReason')
  }

  const { measuredViewport } = reading
  const verdict = verdictForViewport(caseId, reading.measuredViewport)
  const measured = verdict.ok
  const devicePixelRatio = measured ? measuredViewport.devicePixelRatio : spec.window.dpr
  // A caller that knows *why* there is no runtime viewport (the window could not be resized, the
  // reading threw) supplies the reason; it leads the note and the verdict is kept after it. The
  // verdict alone is never dropped, and an explicit note can never turn a fallback into measured.
  const explicitNote = !measured && isStr(reading.measurementNote) && reading.measurementNote.trim()
    ? reading.measurementNote.trim()
    : null
  return {
    case: caseId,
    measured,
    declared: !measured,
    devicePixelRatio,
    dprSource: measured ? 'runtime' : 'CASE_SPEC',
    window: measured
      ? { wCss: measuredViewport.wCss, hCss: measuredViewport.hCss, dpr: devicePixelRatio }
      : { ...spec.window },
    dockMode: reading.dockMode ?? spec.dockMode,
    theme: reading.theme ?? spec.theme,
    chrome: { ...spec.chrome, ...reading.chrome },
    viewport: measured
      ? { heightPx: measuredViewport.heightPx, rows: measuredViewport.rows, cols: measuredViewport.cols, cellHeightPx: measuredViewport.cellHeightPx }
      : { ...spec.viewport },
    bar: { state: reading.state, mounted: true, heightPx: Number.isFinite(reading.barHeightPx) ? reading.barHeightPx : 76 },
    barCollapsed: { afterMs: 8000, heightPx: 0, stillMounted: true, display: 'flex' },
    panes: reading.panes ?? spec.panes,
    trustVisible: { where: reading.trustWhere ?? spec.trustWhere, armed, gateReason: reading.gateReason ?? '' },
    ...(!measured && {
      measurementNote: [explicitNote, verdict.note, reading.measured === true ? 'measured:true alone is not a measurement' : '']
        .filter(Boolean)
        .join('; '),
    }),
  }
}

/**
 * Where the build identity is looked for, operator/exe folder first, then the shipped payload.
 *
 * electron-builder copies `extras/` to `<exe dir>\resources\extras` (see electron-builder.yml
 * `extraResources`), which is exactly where windows-checklist.ps1 reads the identity from. The
 * cwd-relative dev paths stay last so `yarn start` from a checkout keeps working. A metrics file
 * with no build identity is rejected by metrics-check, so this lookup decides PASS vs "invalid".
 *
 * A portable exe is the case that used to break: its `PORTABLE_EXECUTABLE_DIR` is the folder holding
 * the stub, while the payload (and the buildinfo CI wrote into it) is extracted next to the inner
 * exe, which is `process.resourcesPath/..`. Looking only under `base` therefore found nothing unless
 * an operator hand-placed a copy beside the stub, so `data/metrics.json` was never written
 * (t_a9339181). The payload copy is read as a fallback, never over an operator-placed identity.
 * @param {Record<string, string|undefined>} [env]
 * @param {string} [execPath]
 * @param {string} [resourcesPath]  process.resourcesPath under Electron; absent under plain node
 * @returns {string[]}
 */
export function buildInfoPaths (env = process.env, execPath = process.execPath, resourcesPath = process.resourcesPath) {
  const out = []
  let base = null
  const exeDir = (() => {
    const exe = typeof execPath === 'string' ? execPath.trim() : ''
    return exe ? dirname(exe) : null
  })()
  try { base = metricsBaseDir(env, execPath) } catch { /* no exe dir known: dev paths only */ }
  if (base) {
    out.push(
      join(base, 'resources', 'extras', 'smartssh-buildinfo.json'),
      join(base, 'data', 'smartssh-buildinfo.json'),
      join(base, 'extras', 'smartssh-buildinfo.json'),
    )
  }
  // The payload's own copy: read-only, written by CI before packaging, and the identity the exe
  // actually shipped with. `resourcesPath` is unset outside Electron, so the exe-relative form
  // covers a renderer that only knows execPath.
  const shipped = typeof resourcesPath === 'string' ? resourcesPath.trim() : ''
  if (shipped) out.push(join(shipped, 'extras', 'smartssh-buildinfo.json'))
  if (exeDir) out.push(join(exeDir, 'resources', 'extras', 'smartssh-buildinfo.json'))
  out.push(...DEFAULT_BUILDINFO_PATHS)
  return [...new Set(out)]
}

/** Read buildinfo and bind it to the executable this instance is running from. */
export function readBuildInfo (paths = buildInfoPaths(), deps = {}) {
  const injected = isValidSha256(deps.exeSha) ? deps.exeSha : ''
  const defaultCompute = () => readExeSha(deps.env ?? process.env, deps.execPath ?? process.execPath)
  for (const p of paths) {
    if (!p) continue
    let info
    try { info = parseBuildInfo(readFileSync(p, 'utf8')) } catch { continue }
    if (!info) continue

    let sha = isValidSha256(info.sha256) ? info.sha256 : injected
    if (!sha) {
      try {
        const computed = (deps.computeExeSha ?? defaultCompute)()
        if (isValidSha256(computed)) sha = String(computed).toUpperCase()
      } catch { /* unreadable exe: no build identity */ }
    }
    return sha ? { version: formatVersion(info), sha256: sha, commit: info.commit } : null
  }
  return null
}

/**
 * @param {object} options
 * @param {object|(() => object)} options.buffer   terminal buffer reader (getLine/cursorX/baseY/...)
 * @param {{token?: string, tokenTrusted?: boolean, getToken?: () => {token: string, tokenTrusted: boolean}}} [options.token]
 * @param {{now: () => number}} [options.clock]
 * @param {number} [options.intervalMs]      poll interval; 0 disables the internal timer
 * @param {number} [options.quietMs]         settler quiet window
 * @param {number} [options.expireMs]        proposal TTL
 * @param {'on'|'off'} [options.autoRun]     default 'off' — never turned on here
 * @param {'off'|'watch'|'propose'|'readonly_auto'} [options.trust] live trust label read by metrics and the tab chip
 *        (default: 'propose' when armed, 'watch' otherwise). The chip displays this, never a literal.
 * @param {boolean} [options.metrics]        default: SMARTSSH_MEASURE === '1'
 * @param {string} [options.armedWaived]     human waiver reason; default: SMARTSSH_ARMED_WAIVED_REASON
 * @param {string} [options.metricsPath]     default: resolveMetricsPath() -> <exe dir>/data/metrics.json
 * @param {object} [options.build]           {version, sha256, commit}; default: buildinfo on disk
 * @param {(caseId: string, ctx: object) => object} [options.measurement]  per-case reading
 * @param {number} [options.metricsWriteMs]  max age of the on-disk capture while unchanged (default 1s)
 * @param {(path: string, text: string) => void} [options.writeFile]       injectable for tests
 * @param {(error: unknown, info: {where: string, message: string}) => void} [options.onMetricsError]
 *        called once per distinct metrics failure (capture/write/flush) so a swallowed reason is
 *        visible in the app log instead of only as a missing file
 */
export function createProposalService (options = {}) {
  const resolveBuffer = typeof options.buffer === 'function' ? options.buffer : () => options.buffer
  const clock = options.clock ?? { now: () => Date.now() }
  const now = () => Number(clock.now())
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  const expireMs = options.expireMs ?? DEFAULT_EXPIRE_MS
  const autoRun = options.autoRun === 'on' ? 'on' : 'off'
  const writeFile = options.writeFile ?? ((path, text) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, 'utf8')
  })
  const metricsEnabled = options.metrics ?? isMeasureEnabled(process.env)
  const waiverReason = options.armedWaived ?? process.env.SMARTSSH_ARMED_WAIVED_REASON
  const waiver = typeof waiverReason === 'string' ? waiverReason.trim() : ''
  // Resolved lazily: an app run with metrics off never needs an exe path, and a host that has no
  // process.execPath (renderer without node) must not fail service construction over it.
  const metricsPath = () => options.metricsPath ?? resolveMetricsPath(process.env)
  const measurementOptions = options.measurementOptions ?? {}
  const writeMs = options.metricsWriteMs ?? DEFAULT_METRICS_WRITE_MS

  const settler = createSettler({ quietMs: options.quietMs ?? DEFAULT_QUIET_MS })

  let tokenState = { token: '', tokenTrusted: false }
  let stopped = false
  let state = null             // null = no bar mounted
  let everHadProposal = false
  let pending = null           // proposal request that has not cleared the gate yet
  let proposal = null          // the proposal the bar is showing
  let cause = ''               // offline cause: token | network
  let exitCode = null
  // Why the last 批准/唔好 click did not execute. Rendered by the bar (t_d2f53aeb): a refusal the
  // user cannot see is indistinguishable from a button that is not wired at all.
  let refusal = null
  let proposedAt = 0
  // When the bar last entered its current state. A finished bar reports it as the wall clock of the
  // event ("已執行 · 09:49:30"), so the operator can tell a summary from a live proposal.
  let stateAt = 0
  // The clock reading of the dispatch that ran this proposal, or 0 when it never ran (t_e08d1bf0).
  let dispatchedAt = 0
  /**
   * Every relay proposal id whose command was dispatched, and the record of how the last one ended.
   *
   * The defect this closes: a proposal id that had already run could be delivered (or re-mounted)
   * again and offered 批准 a second time. The bridge's own `dispatchedFor` guard stops the duplicate
   * POST but not the duplicate bytes to the shell, so the command really did run twice on the target.
   * One id, one dispatch — enforced here, at the only place a proposal can mount.
   */
  const dispatchedIds = new Set()
  let lastTerminal = null
  let lastGate = { gate: GATE.DIRTY, reason: 'prompt_dirty' }
  // Whether the command the bar is showing was actually fed to the pty. `settling` is entered both
  // while waiting for the terminal to be free (a queued proposal, nothing fed) and after a dispatch
  // (the command is running), and the two must leave `settling` for different states (t_6f9ae800).
  let dispatched = false
  let lastDigest = null
  let published = null
  let timer = null
  let metricsError = null
  let reportedMetricsError = ''
  const listeners = new Set()

  /**
   * Record a metrics failure and hand it to the injected reporter.
   *
   * Before this, `metricsError` was a closure variable that nothing read while the app was running:
   * a dev build whose buildinfo was rejected wrote no file at all and said nothing, and the only
   * observable symptom was an absent `metrics.json` (t_a9339181). The write is retried on the
   * throttle window, so the reporter is called once per distinct failure instead of every 120 ms.
   * A throwing reporter must never break the state machine that owns the bar.
   * @param {unknown} error
   * @param {'capture'|'write'|'flush'} where
   */
  function noteMetricsError (error, where) {
    metricsError = error
    const message = typeof error?.message === 'string' ? error.message : String(error)
    const signature = message
    if (signature === reportedMetricsError) return
    reportedMetricsError = signature
    if (typeof options.onMetricsError === 'function') {
      try {
        options.onMetricsError(error, { where, message })
      } catch { /* a broken reporter must not take the service down with it */ }
    }
  }

  // ---------------------------------------------------------------- token / arming
  // The token is either pushed in (setToken, the latest push's token) or read live from the host.
  let getTokenState = typeof options.getToken === 'function' ? options.getToken : () => tokenState
  if (options.token) setToken(options.token)

  const armed = () => {
    const t = getTokenState() ?? {}
    return t.tokenTrusted === true && typeof t.token === 'string' && t.token.trimEnd().length > 0
  }

  /**
   * The live trust level, derived exactly once. Metrics record it and the tab chip displays it,
   * so the chip can never claim a level the evidence does not have (t_fc6c07a7: the chip hard-wrote
   * `readonly_auto` while this function — and every metrics case — said `propose`).
   * @returns {'off'|'watch'|'propose'|'readonly_auto'}
   */
  const trustLevel = () => options.trust ?? (armed() ? 'propose' : 'watch')

  function setToken (next = {}) {
    if (typeof next === 'string') next = { token: next, tokenTrusted: true }
    tokenState = {
      token: typeof next.token === 'string' ? next.token : '',
      tokenTrusted: next.tokenTrusted === true,
    }
    return { ...tokenState }
  }

  // ---------------------------------------------------------------- buffer -> gate
  function readSnapshot () {
    const b = resolveBuffer()
    if (!b) return null
    const baseY = Number.isInteger(b.baseY) ? b.baseY : 0
    const viewportY = Number.isInteger(b.viewportY) ? b.viewportY : baseY
    const cursorY = Number.isInteger(b.cursorY) ? b.cursorY : (Number.isInteger(b.rows) ? b.rows - 1 : 0)
    const line = typeof b.getLine === 'function' ? b.getLine(baseY + cursorY) : null
    const text = typeof line?.translateToString === 'function' ? line.translateToString(false) : ''
    const cursorX = Number.isInteger(b.cursorX) ? b.cursorX : 0
    const cols = Number.isInteger(b.cols) ? b.cols : text.length
    const rows = Number.isInteger(b.rows) ? b.rows : 24
    const cellAt = typeof line?.getCell === 'function' ? (col) => line.getCell(col) : null

    let prefix
    let tail
    let tailIsHint = false
    if (cellAt) {
      // Cell-accurate form: a JS string index is not a column when wide characters precede the
      // cursor, so the gate is fed cells, not `line.slice(0, cursorX)`.
      const cells = []
      for (let col = 0; col < cols; col++) cells.push(cellAt(col))
      const chars = (cell) => {
        if (!cell) return ''
        if (typeof cell.getChars === 'function') return cell.getChars()
        return ''
      }
      prefix = cells.slice(0, cursorX).map(chars).join('')
      tail = cells.slice(cursorX).map(chars).join('')
      tailIsHint = tailIsHintFromSnapshot({ cursorX, cols, getCell: cellAt })
    }

    return {
      text,
      cursorX,
      cols,
      rows,
      baseY,
      viewportY,
      cursorY,
      altScreen: !!b.altScreen,
      selection: !!b.selection,
      // The whole viewport, not just the cursor row: echoing a command and its output leaves the
      // cursor row (the prompt) identical, so a cursor-row-only digest would look like silence and
      // the settler would never see the output come back.
      viewport: (() => {
        const parts = []
        for (let i = 0; i < rows; i++) {
          const row = typeof b.getLine === 'function' ? b.getLine(baseY + i) : null
          parts.push(typeof row?.translateToString === 'function' ? row.translateToString(true) : '')
        }
        return parts.join('\n')
      })(),
      prefix,
      tail,
      tailIsHint,
    }
  }

  function gateFrom (snapshot) {
    const { token, tokenTrusted } = getTokenState() ?? {}
    const common = {
      token,
      tokenTrusted,
      altScreen: snapshot.altScreen,
      selection: snapshot.selection,
      viewportY: snapshot.viewportY,
      baseY: snapshot.baseY,
    }
    if (typeof snapshot.prefix === 'string') {
      return isAtPrompt({
        ...common,
        prefix: snapshot.prefix,
        tail: snapshot.tail,
        tailIsHint: snapshot.tailIsHint,
      })
    }
    return isAtPrompt({ ...common, line: snapshot.text, cursorX: snapshot.cursorX })
  }

  // ---------------------------------------------------------------- model emission
  const riskOf = () => proposal?.risk ?? pending?.risk ?? 'write'
  /** The relay's own id for what the bar is showing; '' for a locally-proposed command. */
  const proposalKey = () => (typeof proposal?.proposalId === 'string' ? proposal.proposalId : '')

  /**
   * Has the command on the bar already been dispatched?
   *
   * Two keys, because two different defects look the same: a relay proposal is identified across
   * deliveries by its id, while a locally-proposed command that already ran is identified by this
   * instance's own `dispatched` flag (it has no id to be re-delivered under).
   * @param {string} [id]
   */
  function wasDispatched (id = proposalKey()) {
    const key = typeof id === 'string' ? id.trim() : ''
    if (key.length > 0) return dispatchedIds.has(key)
    return dispatched === true
  }

  function buildModel () {
    // `exited` after a dispatch is 已執行; an exit that never ran anything is 已略過. Both are
    // summaries: barModel() refuses a terminal outcome that still offers approve.
    const terminal = state === 'exited' ? (dispatched ? 'executed' : 'dismissed') : ''
    const at = dispatched ? (dispatchedAt || stateAt) : stateAt
    const model = {
      state,
      risk: riskOf(),
      command: proposal?.command ?? '',
      why: proposal?.why ?? '',
      time: proposal?.time ?? '',
      gate: { gate: lastGate.gate, reason: lastGate.reason },
      gateReason: lastGate.reason,
      cause: state === 'offline' ? cause : '',
      exitCode: state === 'exited' ? exitCode : null,
      autoRun,
      // The click was refused: the bar renders the sentence, and `refusal` carries the stable code
      // the acceptance run asserts on. Empty means "nothing was refused".
      refusal: refusal ? refusal.reason : '',
      refusalMessage: refusal ? refusal.message : '',
      // Read-only terminal summary (t_e08d1bf0). `terminal` is machine-readable; `statusLine` is the
      // sentence the bar shows. Neither may appear on a state that can still be approved.
      terminal,
      at,
      statusLine: barStatusLine({ state, terminal, at }),
    }
    // Validate against the DOM contract before anything can see it.
    const built = barModel(model)
    return {
      ...model,
      attrs: built.attrs,
      controls: built.controls,
      canApprove: built.canApprove,
      policy: elementPolicy(state, everHadProposal),
    }
  }

  function publish (model) {
    // Measurement is not a side effect of the bar: it runs on every publish, before the
    // "did the model change" early return and whether or not there is a model at all. An
    // acceptance run has no proposal (no relay token -> state stays null), so binding the capture
    // to the model meant `recordMeasurement` never ran and `measured:true` was unreachable.
    if (metricsEnabled) captureMeasurements(model)
    const key = model === null ? 'null' : JSON.stringify([
      model.state, model.risk, model.command, model.gate.gate, model.gateReason,
      model.cause, model.exitCode, model.autoRun, model.refusal, model.refusalMessage,
    ])
    const prev = published === null ? 'null' : JSON.stringify([
      published.state, published.risk, published.command, published.gate.gate, published.gateReason,
      published.cause, published.exitCode, published.autoRun, published.refusal, published.refusalMessage,
    ])
    published = model
    if (model && model.state) {
      // UI-only ring behind the toolbar's 「提案歷史」 drawer (t_275502a5). Keyed by proposal id +
      // mount time so a state change updates the entry instead of appending a duplicate.
      PROPOSAL_HISTORY = pushProposalHistory(PROPOSAL_HISTORY, {
        id: `${proposalKey() || '(local)'}:${proposedAt}`,
        command: model.command,
        risk: model.risk,
        state: model.state,
        terminal: model.terminal ?? '',
        at: model.at ?? now(),
        label: HISTORY_LABELS[model.terminal] ?? HISTORY_LABELS[model.state] ?? model.state,
      })
    }
    if (key === prev) return
    for (const listener of [...listeners]) {
      try { listener(model) } catch { /* a broken UI listener must not stop the service */ }
    }
  }

  function emit () {
    publish(state === null ? null : buildModel())
    // The tab is alive here: tick() (120ms) and every state move end up here, so the capture that
    // is on disk is always one taken while the terminal still exists. stop() is only a re-flush.
    writeMetricsIfDue()
  }

  // ---------------------------------------------------------------- state moves
  function enter (next, extra = {}) {
    // A state move answers the refusal: the sentence belonged to the click that was refused.
    refusal = null
    if (next === 'hidden') {
      // Remember how the proposal ended before the bar unmounts. This is what a caller can read
      // after 收 to prove "this bar was cleared, and it had already run" (t_e08d1bf0).
      lastTerminal = Object.freeze({
        proposalId: proposalKey(),
        outcome: dispatched ? 'executed' : 'dismissed',
        state,
        at: now(),
      })
      state = null
      proposal = null
      dispatched = false
      dispatchedAt = 0
      stateAt = lastTerminal.at
      emit()
      return
    }
    if (!STATES.includes(next)) throw new Error(`unknown state: ${next}`)
    if (!mayEnter(next, { autoRun, gate: lastGate, risk: riskOf() })) {
      throw new Error(`entry to ${next} refused by mayEnter`)
    }
    state = next
    stateAt = now()
    if (next === 'executing') {
      dispatched = true
      dispatchedAt = stateAt
      // One id, one dispatch. Recorded on entry so a re-delivery of the same proposal can be refused
      // at propose() — before a second bar (and a second 批准) can exist.
      const key = proposalKey()
      if (key.length > 0) dispatchedIds.add(key)
    }
    if (extra.cause !== undefined) cause = extra.cause
    if (extra.exitCode !== undefined) exitCode = extra.exitCode
    if (LIVE_STATES.includes(next)) cause = ''
    if (next === 'proposed') { proposedAt = now(); everHadProposal = true }
    emit()
  }

  function act (action, ctx = {}) {
    if (stopped || state === null) return null
    // A refusal to run the same command twice is not a state-machine nicety: the bytes would reach
    // the shell again and the target machine would execute it a second time (t_e08d1bf0).
    if (action === 'approve' || action === 'confirm_code' || action === 'run_now') {
      if (wasDispatched()) {
        throw new Error(`already_dispatched: proposal ${proposalKey() || '(no id)'} has already run`)
      }
    }
    const next = transition(state, action, {
      risk: riskOf(),
      gate: lastGate,
      autoRun,
      proposal: proposal ?? {},
      code: ctx.code,
      cause: state === 'offline' ? cause : ctx.cause,
    })
    if (next === 'hidden') { enter('hidden'); return 'hidden' }
    enter(next, ctx)
    return next
  }

  function startProposal () {
    proposal = pending
    pending = null
    dispatched = false
    dispatchedAt = 0
    enter(stateFor('proposal'))
  }

  // ---------------------------------------------------------------- public API
  /**
   * Ask for a proposal. It is not shown until the gate is clean and the terminal is quiet: the
   * gate, not this call, decides when a command may be proposed.
   *
   * `proposalId` is the relay's id for this proposal. It is what makes `already_dispatched` possible:
   * a relay that re-delivers a proposal it has already had executed, or a tab that reconnects and
   * re-reads its inbox, must not grow a second bar whose 批准 would run the command again.
   */
  function propose (request = {}) {
    if (typeof request.command !== 'string' || request.command.trim().length === 0) {
      throw new Error('propose() requires a non-empty command')
    }
    const risk = request.risk ?? 'write'
    if (!['read', 'write', 'danger'].includes(risk)) throw new Error(`unknown risk: ${risk}`)
    const proposalId = typeof request.proposalId === 'string' ? request.proposalId.trim() : ''
    // Checked before `busy`: the honest answer for a re-delivered proposal is that it already ran,
    // not that some other bar happens to be up.
    if (proposalId.length > 0 && dispatchedIds.has(proposalId)) {
      return { queued: false, reason: 'already_dispatched', proposalId }
    }
    if (state !== null) return { queued: false, reason: 'busy', state }
    pending = { ...request, risk, proposalId }
    // The id is returned only when there is one, so a locally-proposed command keeps the exact
    // `{queued:true}` shape callers and tests already read.
    return proposalId ? { queued: true, proposalId } : { queued: true }
  }

  function cancelPending () { pending = null }

  /** The host calls this the moment it feeds bytes to the pty. */
  function noteFeed () {
    // Do NOT clear the digest: the next poll must see the echo as new output and prove it came
    // back after the feed (settler gate (a)), or every dispatched command would look dead.
    settler.onFeed(now())
    return settler.state()
  }

  function noteExit (code = null) {
    exitCode = Number.isInteger(code) ? code : null
    return exitCode
  }

  /** Losing the relay token is not a user error: offline/token offers reset_token, not retry. */
  function noteOffline (why = 'network') {
    if (!['token', 'network'].includes(why)) throw new Error(`unknown offline cause: ${why}`)
    if (stopped) return null
    // Through enter(): an entry check, the cause, and one publish, not a second state machine.
    enter(stateFor('token_lost'), { cause: why })
    return state
  }

  function dispatchFailed () {
    if (stopped) return null
    enter(stateFor('dispatch_failed'))
    return state
  }

  /**
   * Record why a 批准/唔好 click did not execute, so the bar can say it.
   *
   * The reason is not a state: the bar stays where it is (the user must still be able to correct the
   * condition and press again), so this does not go through `enter()`. An empty or unknown reason is
   * refused here rather than rendered as a blank line.
   * @param {{reason: string, message?: string}} refusalInput
   */
  function noteRefusal (refusalInput = {}) {
    const reason = typeof refusalInput.reason === 'string' ? refusalInput.reason.trim() : ''
    if (reason.length === 0) throw new Error('noteRefusal() requires a reason')
    const message = typeof refusalInput.message === 'string' && refusalInput.message.trim().length > 0
      ? refusalInput.message.trim()
      : reason
    refusal = { reason, message }
    if (stopped) return refusal
    emit()
    return refusal
  }

  // ---------------------------------------------------------------- tick
  function tick () {
    if (stopped) return state
    const t = now()
    const snapshot = readSnapshot()
    if (!snapshot) return state

    const raw = gateFrom(snapshot)
    const digest = [snapshot.viewport, snapshot.cursorX, snapshot.baseY, snapshot.viewportY, snapshot.altScreen ? 1 : 0].join('\u0000')
    // The first poll has nothing to compare against: whatever is already on screen is not "new
    // output", so it must not start a quiet window or a proposal could never be clean.
    if (lastDigest !== null && digest !== lastDigest) {
      settler.onOutput(t, { promptLine: raw.gate === GATE.CLEAN })
    }
    lastDigest = digest
    // The prompt-line observation is not the same fact as "the screen changed" (t_6f9ae800). An
    // untrusted token becoming trusted goes dirty -> clean with no pixel moving, and a digest-only
    // observer then never records the prompt: the gate reads `clean` while the settler sits in
    // `settling/no_prompt_line` for ever. Every clean tick proves the prompt line; notePrompt()
    // does not touch the quiet window, and gate (a) stays digest-driven.
    if (raw.gate === GATE.CLEAN) settler.notePrompt(t)
    lastGate = settler.evaluate(t, raw)

    // Arming is checked before anything else: a lost token invalidates every live state.
    if (state !== null && LIVE_STATES.includes(state) && !armed()) {
      enter(stateFor('token_lost'), { cause: 'token' })
      return state
    }

    switch (state) {
      case null:
        if (pending) {
          if (lastGate.gate === GATE.CLEAN) startProposal()
          else if (lastGate.gate === GATE.SETTLING) enter(stateFor('settle'))
        }
        break
      case 'proposed':
      case 'counting':
        if (t - proposedAt >= expireMs) enter(stateFor('expire'))
        break
      case 'executing':
      case 'settling': {
        // t_6f9ae800: `settling` has two owners. Waiting for the terminal to be free ends in the
        // proposal starting; only a command that was actually fed ends in `exited`. The old code
        // sent both to `exited`, which dropped the queued proposal and reported a run that never
        // happened (state=exited, exitCode=null, command='').
        if (lastGate.gate === GATE.CLEAN && state === 'settling' && !dispatched) {
          if (pending) startProposal()
          else enter('hidden')
          break
        }
        const next = lastGate.gate === GATE.CLEAN
          ? stateFor('exit')
          : (lastGate.gate === GATE.SETTLING && state === 'executing' ? stateFor('settle') : null)
        if (next === 'exited') enter(next, { exitCode: pendingExitCode() })
        else if (next === 'settling') enter(next)
        break
      }
      default:
        break
    }
    emit()
    return state
  }

  const pendingExitCode = () => (exitCode === null ? null : exitCode)

  // ---------------------------------------------------------------- metrics
  // Capture and flush are deliberately independent of the proposal state machine and of whether
  // the bar has a model at all. The acceptance run passes no relay token, so `state` stays null;
  // the window is nevertheless real, and only a capture taken while the tab is alive can prove it.
  //
  //  * captureMeasurements() runs on every publish (i.e. every tick and every state move) and
  //    keeps the best evidence per case: real geometry is never replaced by a declared fallback,
  //    so a torn-down frontend cannot rewrite measured:true back into CASE_SPEC numbers.
  //  * writeMetricsIfDue() persists while the tab is alive — immediately when the evidence
  //    changed, otherwise at most every `metricsWriteMs`. Disk is not polled at 120ms.
  //  * flushMetrics()/stop() re-flush the cache only; by then the frontend may already be gone.
  const measurements = new Map()
  // `caseId -> { attempts, firstReason, lastReason }` for every sweep stop that asked for a reading.
  // A stop's own reason is evidence: it says what the window looked like *while it was at that
  // geometry*. A later tick only ever sees the window after the sweep restored it, so it may not
  // overwrite a stop failure with "runtime window 683x512 is not case 900-high-split" (t_b10bd9b5).
  const stopEvidence = new Map()
  let last = null
  let liveVersion = 0        // bumped when a case gains real geometry: that evidence is written now
  let writtenLiveVersion = -1
  let lastWriteAt = 0

  /** Read one case right now, exactly as the poll would: the raw reading plus its judged record. */
  function readCaseNow (caseId) {
    const barState = last?.state ?? state ?? 'proposed'
    const reading = typeof options.measurement === 'function'
      ? (options.measurement(caseId, { state: barState, model: last ?? null, gate: lastGate }) ?? {})
      : { measurementNote: 'the host has no runtime measurement hook, so no viewport was read' }
    const measurement = buildMeasurement(caseId, {
      ...measurementOptions, ...reading, state: barState, armed: armed(), gateReason: lastGate.reason,
    })
    return { reading, measurement }
  }

  /** The sentence a case keeps when the stop itself could not produce a viewport. */
  function stopNote (caseId, stop) {
    const first = stop.firstReason || 'no reason was reported'
    const head = `sweep stop reading for ${caseId} (attempt ${stop.attempts}): ${first}`
    return stop.lastReason && stop.lastReason !== first ? `${head}; last: ${stop.lastReason}` : head
  }

  /**
   * One reading taken because the sweep stopped here and asked for it, instead of the 120ms poll
   * happening to look at the right moment.
   *
   * Two things this adds over a poll tick:
   *  * the stop is recorded even when the poll would have missed it entirely (a resize leaves the
   *    terminal without layout for a few frames);
   *  * when the stop cannot read the case, the reason is kept as that case's evidence and no later
   *    tick may replace it.
   *
   * The returned object is also the reply the main process waits for, so the sweep can retry until
   * `measured` is true or its budget is spent.
   *
   * @param {string} caseId
   * @param {{attempt?: number}} [opts]
   */
  function measureNow (caseId, opts = {}) {
    if (!CASE_IDS.includes(caseId)) throw new Error(`unknown case id: ${caseId}`)
    const attempt = Number.isInteger(opts.attempt) && opts.attempt > 0 ? opts.attempt : 1
    let reading = {}
    let next = null
    let reason = ''
    try {
      ({ reading, measurement: next } = readCaseNow(caseId))
      reason = next.measured === true ? '' : (next.measurementNote ?? '')
    } catch (error) {
      noteMetricsError(error, 'stop')
      reason = `reading ${caseId} at the sweep stop failed: ${error && error.message ? error.message : String(error)}`
    }
    const prevStop = stopEvidence.get(caseId)
    const stop = {
      attempts: Math.max(prevStop?.attempts ?? 0, attempt),
      firstReason: prevStop?.firstReason || reason || 'no reason was reported',
      lastReason: reason || prevStop?.lastReason || 'no reason was reported',
    }
    stopEvidence.set(caseId, stop)

    const known = measurements.get(caseId)
    if (next && next.measured === true) {
      if (known?.measured !== true) liveVersion++
      measurements.set(caseId, next)
    } else if (next && known?.measured !== true) {
      measurements.set(caseId, { ...next, measurementNote: stopNote(caseId, stop) })
    }
    // A stop happens once per case per run: write straight away so the reason survives a crash,
    // instead of waiting for the 1s heartbeat or for teardown.
    try {
      if (metricsEnabled && measurements.size > 0) writeMetricsFile()
    } catch (error) {
      noteMetricsError(error, 'stop-write')
    }
    return {
      measured: next?.measured === true,
      measuredViewport: next?.measured === true ? (reading.measuredViewport ?? null) : null,
      note: next?.measured === true ? '' : stopNote(caseId, stop),
      attempts: stop.attempts,
    }
  }

  function captureMeasurements (model) {
    if (typeof options.measurement !== 'function') return false
    if (model) last = model
    const isArmed = armed()
    const gate = lastGate
    const barState = model?.state ?? last?.state ?? state ?? 'proposed'
    let changed = false
    for (const id of CASE_IDS) {
      let next
      try {
        const reading = options.measurement(id, { state: barState, model: model ?? last ?? null, gate }) ?? {}
        next = buildMeasurement(id, {
          ...measurementOptions, ...reading, state: barState, armed: isArmed, gateReason: gate.reason,
        })
      } catch (error) {
        noteMetricsError(error, 'capture')
        continue
      }
      const prev = measurements.get(id)
      // Evidence, not a cache entry: only another real measurement may replace a live one. An
      // empty reading here means the frontend is gone or the window now matches a different case.
      if (prev?.measured === true && next.measured !== true) continue
      // A stop's own reason outranks a later tick. Anything the poll sees now is the window after
      // the sweep moved on or restored it -- it describes the sweep, not the stop that failed.
      const stop = stopEvidence.get(id)
      if (stop && next.measured !== true) next = { ...next, measurementNote: stopNote(id, stop) }
      // Real geometry arrives once per window layout, not once per gate flip: only that bumps
      // liveVersion, so a settling<->clean flip cannot turn the 120ms poll into a write loop.
      if (next.measured === true && prev?.measured !== true) liveVersion++
      if (prev && JSON.stringify(prev) === JSON.stringify(next)) continue
      measurements.set(id, next)
      changed = true
    }
    return changed
  }

  function metricsDocument () {
    const build = options.build ?? readBuildInfo()
    if (!build) throw new Error('UI metrics need build identity: pass build, or ship resources/extras/smartssh-buildinfo.json next to the exe')
    const gate = last?.gate ?? lastGate
    const isArmed = armed()
    const trust = trustLevel()
    const decorate = (measurement) => ({
      ...measurement,
      gate: gate.gate,
      gateReason: gate.reason,
      trust,
      // Cached geometry may predate a token change; use the document's live trust snapshot.
      trustVisible: { ...measurement.trustVisible, armed: isArmed, gateReason: gate.reason },
      autoRun,
      barMountedWhenNoProposal: false,
    })
    const barState = last?.state ?? state ?? 'proposed'
    // Once a capture has run, the document is built from captured readings only: calling the host
    // again during teardown is exactly how a dead component used to turn live geometry into
    // "no runtime viewport was supplied".
    const canReadHost = measurements.size === 0 && typeof options.measurement === 'function'
    const cases = CASE_IDS.map((id) => {
      const measurement = measurements.get(id)
      if (measurement) return decorate(measurement)
      const reading = canReadHost
        ? options.measurement(id, { state: barState, model: last ?? null, gate }) ?? {}
        : {}
      return decorate(buildMeasurement(id, {
        ...measurementOptions, ...reading, state: barState, armed: isArmed, gateReason: gate.reason,
      }))
    })
    // An explicit human reason is the only way all-unarmed metrics may pass; the judge prints it.
    return JSON.parse(writeMetrics({ build, cases, ...(waiver ? { armedWaived: { reason: waiver } } : {}) }))
  }

  function writeMetricsFile () {
    const doc = metricsDocument()
    const path = metricsPath()
    writeFile(path, JSON.stringify(doc))
    writtenLiveVersion = liveVersion
    lastWriteAt = now()
    return { path, doc }
  }

  /**
   * Persist while the tab is alive: immediately when a case gains real geometry, otherwise at most
   * once per `metricsWriteMs` (a gate/trust/state change rides along with that heartbeat).
   */
  function writeMetricsIfDue () {
    if (!metricsEnabled || measurements.size === 0) return null
    const due = liveVersion !== writtenLiveVersion || now() - lastWriteAt >= writeMs
    if (!due) return null
    try {
      return writeMetricsFile()
    } catch (error) {
      noteMetricsError(error, 'write')
      lastWriteAt = now() // retry after the throttle window, not on every poll
      return null
    }
  }

  function flushMetrics () {
    if (!metricsEnabled) return null
    if (metricsError) throw metricsError
    return writeMetricsFile()
  }

  // ---------------------------------------------------------------- lifecycle
  function subscribe (listener) {
    if (typeof listener !== 'function') throw new Error('subscribe() requires a function')
    listeners.add(listener)
    if (published) listener(published)
    return () => listeners.delete(listener)
  }

  function start () {
    if (stopped || timer || !(intervalMs > 0)) return
    timer = setInterval(tick, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function stop () {
    if (stopped) return
    stopped = true
    if (timer) { clearInterval(timer); timer = null }
    if (metricsEnabled) {
      try { flushMetrics() } catch (error) { noteMetricsError(error, 'flush') }
    }
    listeners.clear()
  }

  if ((options.schedule ?? intervalMs > 0) === true) start()

  return {
    // observation
    tick,
    /**
     * Read one case because the sweep stopped at its geometry and asked (t_b10bd9b5). The stop is
     * recorded as that case's evidence; a failed stop keeps its own reason for ever.
     */
    measureNow,
    subscribe,
    start,
    stop,
    model: () => (state === null ? null : buildModel()),
    gate: () => ({ ...lastGate }),
    state: () => state,
    everHadProposal: () => everHadProposal,
    settlerState: () => settler.state(),
    /**
     * One id, one dispatch (t_e08d1bf0). Callers that only hold the model (barActions) ask this
     * before they move the state, so the refusal is a sentence the operator reads, not an exception.
     */
    wasDispatched: (id) => wasDispatched(id),
    /** The clock reading of the dispatch that ran the proposal on the bar, or 0 if it never ran. */
    dispatchedAt: () => dispatchedAt,
    /** How the previous bar ended: { proposalId, outcome: 'executed'|'dismissed', state, at }. */
    lastTerminal: () => (lastTerminal ? { ...lastTerminal } : null),
    // token / arming
    setToken,
    armed,
    trust: trustLevel,
    // proposal lifecycle
    propose,
    cancelPending,
    approve: () => act('approve'),
    confirmCode: (code) => act('confirm_code', { code }),
    runNow: () => act('run_now'),
    cancel: () => act('cancel'),
    reject: () => act('reject'),
    dismiss: () => act('dismiss'),
    askAgain: () => act('ask_again'),
    expand: () => act('expand'),
    ctrlC: () => act('ctrl_c'),
    resetToken: () => act('reset_token'),
    retry: () => act('retry'),
    copyDiag: () => act('copy_diag'),
    // terminal / transport events
    noteFeed,
    noteExit,
    noteOffline,
    dispatchFailed,
    // click refusals (the bar renders these)
    noteRefusal,
    refusal: () => (refusal ? { ...refusal } : null),
    // metrics
    flushMetrics,
    metricsError: () => metricsError,
  }
}
