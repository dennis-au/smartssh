// contract: v57
// barActions.mjs — the bar's 批准 / 唔好 buttons, connected to the proposal service and the pty.
//
// The dead path this module exists to kill (t_d2f53aeb): `smartsshBar` declared `@Output() approve`
// and `@Output() reject`, the pug mounted the component with `[model]` only, `.act(` had zero
// non-test callers and `(approve)` had zero bindings. A proposal could reach ARMED, the bar could
// render 批准, and pressing it did nothing at all — no state change, no relay dispatch, no bytes to
// the shell. Two independent wirings were missing: DOM -> service, and service -> pty.
//
// Design rules (deliberate, not incidental):
//  * No Angular and no Electron import, exactly like proposalService.mjs / barModel.mjs, so the code
//    the button runs is the code `node --test` runs. The component owns the DOM binding; this module
//    owns the decision, the state move, the feed and the record.
//  * Fail-closed. A click may only execute when the session is armed AND the proposal was delivered
//    to THIS tab's own relay identity. Anything else is refused with a sentence the bar renders —
//    never silently, never as an exception the click handler would swallow.
//  * One record per click, whether it executed or was refused, with a fixed key set. The record is
//    the machine-verifiable half of the contract; it never carries the relay token, the prompt token
//    or any terminal output.

/** Why a click did not execute. Stable codes: the record, the bar and the tests all read these. */
export const REFUSAL_REASONS = Object.freeze({
  /** No relay-verified prompt token: the session is not armed, so nothing may run. */
  UNARMED: 'unarmed',
  /** The proposal was not delivered to this tab's relay identity (or the identity is unknown). */
  TARGET: 'target_not_allowed',
  /** This tab has no live shell, so there is nowhere to put the bytes. */
  SHELL: 'shell_not_ready',
  /** The state machine refused the move (danger needs confirm_code, stale bar, ...). */
  STATE: 'state_refused',
  /** The bar was mounted but the service has no proposal to act on. */
  NO_PROPOSAL: 'no_proposal',
  /**
   * This exact proposal already ran. t_e08d1bf0: a re-delivered proposal could be approved twice,
   * and the command really did execute twice on the target machine. One id, one dispatch.
   */
  ALREADY_DISPATCHED: 'already_dispatched',
})

const nonempty = value => typeof value === 'string' && value.trim().length > 0
const str = value => (typeof value === 'string' ? value : '')

/**
 * The sentence the bar shows when a click is refused. It must be readable on its own: the user has
 * to know which of the two conditions failed, because the remedy differs (arm the session vs ask
 * Hermes again), and it must never quote a token.
 */
export function refusalMessage (reason, detail = '') {
  const suffix = nonempty(detail) ? `（${detail}）` : ''
  switch (reason) {
    case REFUSAL_REASONS.UNARMED:
      return `未武裝：未收到 relay 驗證嘅 prompt token，批准唔會執行${suffix}`
    case REFUSAL_REASONS.TARGET:
      return `呢個提案唔屬於呢個 tab，唔會執行${suffix}`
    case REFUSAL_REASONS.SHELL:
      return `終端連線唔喺度，批准唔會執行${suffix}`
    case REFUSAL_REASONS.STATE:
      return `bar 而家唔收批准，唔會執行${suffix}`
    case REFUSAL_REASONS.NO_PROPOSAL:
      return `冇待批嘅提案${suffix}`
    case REFUSAL_REASONS.ALREADY_DISPATCHED:
      return `呢個提案已經執行過，唔會再跑一次${suffix}`
    default:
      return `批准唔會執行${suffix}`
  }
}

/**
 * The target allowlist: a proposal may only run on the tab+session the relay delivered it to.
 *
 * `proposalTarget` is what the relay's inbox poll said this proposal was addressed to; `own` is
 * this tab's own registered identity. Both must be known and equal, otherwise a proposal pushed for
 * tab B could be approved on tab A — the relay would reject that dispatch with 400, but by then the
 * user has been told the command ran. Fail closed: unknown is not permission.
 *
 * @param {{proposalTarget?: {tabId?: string, sessionId?: string}, own?: {tabId?: string, sessionId?: string}}} [input]
 * @returns {{ok: boolean, reason: string, message: string}}
 */
export function targetAllowlist ({ proposalTarget, own } = {}) {
  const target = proposalTarget ?? {}
  const self = own ?? {}
  const targetTab = str(target.tabId)
  const targetSession = str(target.sessionId)
  const ownTab = str(self.tabId)
  const ownSession = str(self.sessionId)
  if (!nonempty(targetTab) || !nonempty(ownTab)) {
    return { ok: false, reason: REFUSAL_REASONS.TARGET, message: refusalMessage(REFUSAL_REASONS.TARGET, '未知道提案或本機嘅 tab 身份') }
  }
  if (targetTab !== ownTab) {
    return { ok: false, reason: REFUSAL_REASONS.TARGET, message: refusalMessage(REFUSAL_REASONS.TARGET, `提案 tab ${targetTab}，本機 tab ${ownTab}`) }
  }
  // A session mismatch means the shell behind this tab was replaced: the relay treats that as a
  // different target too, so the old proposal must not execute here.
  if (nonempty(targetSession) && nonempty(ownSession) && targetSession !== ownSession) {
    return { ok: false, reason: REFUSAL_REASONS.TARGET, message: refusalMessage(REFUSAL_REASONS.TARGET, 'session 已經換咗') }
  }
  return { ok: true, reason: '', message: '' }
}

/**
 * Everything a 批准 click is allowed to do, decided without touching the DOM.
 * Order matters: an unarmed session is refused before the state is inspected, because "no token"
 * is the fact the user must see (the remedy is to re-arm, not to re-ask Hermes).
 *
 * `dispatched` is checked before the state, and that order is the point (t_e08d1bf0): a proposal
 * that already ran is usually in `exited`, where a state-first guard would answer "bar 而家唔收批准"
 * — true, but useless. The operator needs to know the command already executed.
 *
 * @param {{armed?: boolean, state?: string|null, dispatched?: boolean, target?: object, own?: object}} [input]
 */
export function approveGuard ({ armed, state, dispatched, target, own } = {}) {
  if (armed !== true) {
    return { ok: false, reason: REFUSAL_REASONS.UNARMED, message: refusalMessage(REFUSAL_REASONS.UNARMED) }
  }
  if (dispatched === true) {
    return { ok: false, reason: REFUSAL_REASONS.ALREADY_DISPATCHED, message: refusalMessage(REFUSAL_REASONS.ALREADY_DISPATCHED) }
  }
  if (state === null || state === undefined) {
    return { ok: false, reason: REFUSAL_REASONS.NO_PROPOSAL, message: refusalMessage(REFUSAL_REASONS.NO_PROPOSAL) }
  }
  if (state !== 'proposed') {
    return { ok: false, reason: REFUSAL_REASONS.STATE, message: refusalMessage(REFUSAL_REASONS.STATE, `state=${state}`) }
  }
  const allow = targetAllowlist({ proposalTarget: target, own })
  if (!allow.ok) return allow
  return { ok: true, reason: '', message: '' }
}

/**
 * The machine-verifiable record of one click. Fixed key set, strings only, no free-form objects:
 * a record is read by the acceptance checklist, so it may not smuggle a token or a buffer window.
 */
export const ACTION_KEYS = Object.freeze([
  'at', 'action', 'outcome', 'reason', 'message', 'proposalId', 'tabId', 'sessionId', 'state',
])

export function actionRecord (entry = {}) {
  return Object.freeze({
    at: Number.isFinite(entry.at) ? entry.at : 0,
    action: str(entry.action),
    outcome: str(entry.outcome),
    reason: str(entry.reason),
    message: str(entry.message),
    proposalId: str(entry.proposalId),
    tabId: str(entry.tabId),
    sessionId: str(entry.sessionId),
    state: str(entry.state),
  })
}

/**
 * @param {object} options
 * @param {object} options.service                  proposalService (armed/state/model/approve/reject/noteRefusal)
 * @param {() => {tabId?: string, sessionId?: string}} [options.target]  the proposal's relay target
 * @param {() => {tabId?: string, sessionId?: string}} [options.own]     this tab's relay identity
 * @param {() => string} [options.proposalId]       relay proposal id, recorded only
 * @param {(command: string) => void} [options.feed] writes the approved command to the shell
 * @param {(record: object) => void} [options.record] host-side log sink (never gets the token)
 * @param {{now: () => number}} [options.clock]
 */
export function createProposalActions (options = {}) {
  const { service } = options
  if (!service || typeof service.approve !== 'function' || typeof service.reject !== 'function') {
    throw new Error('createProposalActions requires a proposal service with approve()/reject()')
  }
  const clock = options.clock ?? { now: () => Date.now() }
  const now = () => Number(clock.now())
  const read = value => (typeof value === 'function' ? value() : value)
  const log = []

  const identity = () => {
    const target = read(options.target) ?? {}
    return {
      proposalId: str(read(options.proposalId) ?? target.proposalId),
      tabId: str(target.tabId),
      sessionId: str(target.sessionId),
    }
  }

  /**
   * Has the proposal on the bar already been dispatched?
   *
   * The service owns that fact. It is asked **without an id** on purpose: only the service knows which
   * proposal is actually mounted, so a stale relay id (the previous proposal's, still sitting in the
   * host's context after 收) can never refuse a fresh bar. An unreadable answer is `false` here and
   * the service refuses the move a second time when the click reaches it — this guard exists so the
   * operator gets a sentence, not so it can be the only defence.
   */
  function alreadyDispatched () {
    try {
      if (typeof options.dispatched === 'function') return options.dispatched() === true
      if (typeof service.wasDispatched === 'function') return service.wasDispatched() === true
    } catch { /* an unreadable dispatch state must not turn into permission */ }
    return false
  }

  function recordClick (entry) {
    const row = actionRecord({ at: now(), ...identity(), state: str(service.state()),
      ...entry })
    log.push(row)
    if (log.length > 50) log.shift()
    try {
      options.record?.(row)
    } catch { /* a broken recorder must not undo an approval that already happened */ }
    return row
  }

  function refuse (action, verdict) {
    // The bar renders this: a refusal that only reached the console would be indistinguishable
    // from the dead button this module replaces.
    try {
      service.noteRefusal?.({ reason: verdict.reason, message: verdict.message })
    } catch { /* the service may be stopped; the record below still lands */ }
    const row = recordClick({ action, outcome: 'refused', reason: verdict.reason, message: verdict.message })
    return { ok: false, action, outcome: 'refused', reason: verdict.reason, message: verdict.message, record: row }
  }

  function feedCommand (command) {
    if (typeof options.feed !== 'function') return { ok: false, reason: 'no_feed' }
    try {
      // The host's sendInput() announces the feed to the settler in the same call, so the settle
      // window starts from the byte that actually reached the shell.
      options.feed(command + '\r')
      return { ok: true, reason: '' }
    } catch (error) {
      return { ok: false, reason: str(error?.message) || 'feed_failed' }
    }
  }

  /**
   * 批准. Returns the same shape as the record so a caller (or a test) can assert one object.
   * The relay dispatch is not issued here: `proposalService.approve()` moves the bar to `executing`
   * and the relay bridge — subscribed to that model — POSTs command.dispatch. That keeps one state
   * machine, and it is why this path cannot dispatch twice.
   */
  function approve () {
    const verdict = approveGuard({
      armed: service.armed() === true,
      state: service.state(),
      dispatched: alreadyDispatched(),
      target: read(options.target),
      own: read(options.own),
    })
    if (!verdict.ok) return refuse('approve', verdict)

    // A tab whose shell went away has nowhere to put the bytes. Refuse before the state moves, so
    // the bar never reports 執行中 for a command that never left the app.
    if (typeof options.canFeed === 'function' && options.canFeed() !== true) {
      return refuse('approve', { reason: REFUSAL_REASONS.SHELL, message: refusalMessage(REFUSAL_REASONS.SHELL) })
    }

    // The command is read before the move: after `executing` the bar keeps the same proposal, but
    // reading it once makes the fed bytes provably the bytes that were shown.
    const command = str(service.model()?.command)

    let next
    try {
      next = service.approve()
    } catch (error) {
      // The service refuses a second dispatch of the same proposal itself; map it to the reason the
      // operator can act on instead of the generic "state refused" (t_e08d1bf0).
      const message = str(error?.message) || 'transition refused'
      if (message.startsWith(REFUSAL_REASONS.ALREADY_DISPATCHED)) {
        return refuse('approve', {
          reason: REFUSAL_REASONS.ALREADY_DISPATCHED,
          message: refusalMessage(REFUSAL_REASONS.ALREADY_DISPATCHED),
        })
      }
      return refuse('approve', {
        reason: REFUSAL_REASONS.STATE,
        message: refusalMessage(REFUSAL_REASONS.STATE, message),
      })
    }
    if (next === null || next === undefined) {
      return refuse('approve', { reason: REFUSAL_REASONS.NO_PROPOSAL, message: refusalMessage(REFUSAL_REASONS.NO_PROPOSAL) })
    }

    if (next === 'executing') {
      const fed = feedCommand(command)
      const row = recordClick({
        action: 'approve',
        outcome: fed.ok ? 'dispatched' : 'feed_failed',
        reason: fed.ok ? '' : fed.reason,
        message: fed.ok ? '' : `命令未寫入 shell：${fed.reason}`,
      })
      return { ok: true, action: 'approve', outcome: row.outcome, state: next, command, record: row }
    }

    // autoRun is 'off' by contract, so this is the countdown branch (read tier only). No feed:
    // the countdown path owns its own run_now control, and approving there must not double-fire.
    const row = recordClick({ action: 'approve', outcome: str(next) || 'accepted' })
    return { ok: true, action: 'approve', outcome: row.outcome, state: next, command: '', record: row }
  }

  /** 唔好. The relay bridge turns the `rejected` model edge into POST /v1/proposal/<id>/reject. */
  function reject () {
    if (service.state() === null || service.state() === undefined) {
      return refuse('reject', { reason: REFUSAL_REASONS.NO_PROPOSAL, message: refusalMessage(REFUSAL_REASONS.NO_PROPOSAL) })
    }
    let next
    try {
      next = service.reject()
    } catch (error) {
      return refuse('reject', {
        reason: REFUSAL_REASONS.STATE,
        message: refusalMessage(REFUSAL_REASONS.STATE, str(error?.message) || 'transition refused'),
      })
    }
    if (next === null || next === undefined) {
      return refuse('reject', { reason: REFUSAL_REASONS.NO_PROPOSAL, message: refusalMessage(REFUSAL_REASONS.NO_PROPOSAL) })
    }
    const row = recordClick({ action: 'reject', outcome: str(next) })
    return { ok: true, action: 'reject', outcome: row.outcome, state: next, record: row }
  }

  /**
   * The bar's own exit. `dismiss` (收) and `ask_again` (再問) move no bytes and write nothing to the
   * relay: they only clear the bar.
   *
   * t_e08d1bf0: neither output had a listener in 1.0.251, so 收 was a dead button. The bar reached
   * `exited` and stayed mounted for ever, its proposal text unchanged, and every later proposal was
   * answered `{queued:false, reason:'busy'}` by a bar that could not be closed.
   */
  function simpleAction (action) {
    if (service.state() === null || service.state() === undefined) {
      return refuse(action, { reason: REFUSAL_REASONS.NO_PROPOSAL, message: refusalMessage(REFUSAL_REASONS.NO_PROPOSAL) })
    }
    let next
    try {
      next = action === 'dismiss' ? service.dismiss() : service.askAgain()
    } catch (error) {
      return refuse(action, {
        reason: REFUSAL_REASONS.STATE,
        message: refusalMessage(REFUSAL_REASONS.STATE, str(error?.message) || 'transition refused'),
      })
    }
    const row = recordClick({ action, outcome: next === 'hidden' ? 'cleared' : str(next) })
    return { ok: next === 'hidden', action, outcome: row.outcome, state: next, record: row }
  }

  function dismiss () { return simpleAction('dismiss') }

  function askAgain () { return simpleAction('ask_again') }

  /**
   * Ctrl+C 斷: interrupt the running command and take the bar to `aborted`.
   *
   * The button's label is a promise about the shell, so it sends the interrupt byte (0x03) and then
   * moves the bar. A bar that only changed its own state would claim to have broken a command that
   * is still running.
   */
  function ctrlC () {
    const state = service.state()
    if (state === null || state === undefined) {
      return refuse('ctrl_c', { reason: REFUSAL_REASONS.NO_PROPOSAL, message: refusalMessage(REFUSAL_REASONS.NO_PROPOSAL) })
    }
    if (typeof options.canFeed === 'function' && options.canFeed() !== true) {
      return refuse('ctrl_c', { reason: REFUSAL_REASONS.SHELL, message: refusalMessage(REFUSAL_REASONS.SHELL) })
    }
    if (typeof options.feed === 'function') {
      try { options.feed('\u0003') } catch (error) {
        return refuse('ctrl_c', { reason: REFUSAL_REASONS.SHELL, message: refusalMessage(REFUSAL_REASONS.SHELL, str(error?.message)) })
      }
    }
    let next
    try {
      next = service.ctrlC()
    } catch (error) {
      return refuse('ctrl_c', {
        reason: REFUSAL_REASONS.STATE,
        message: refusalMessage(REFUSAL_REASONS.STATE, str(error?.message) || 'transition refused'),
      })
    }
    const row = recordClick({ action: 'ctrl_c', outcome: str(next) })
    return { ok: true, action: 'ctrl_c', outcome: row.outcome, state: next, record: row }
  }

  return {
    approve,
    reject,
    dismiss,
    askAgain,
    ctrlC,
    log: () => log.slice(),
    last: () => log[log.length - 1] ?? null,
  }
}
