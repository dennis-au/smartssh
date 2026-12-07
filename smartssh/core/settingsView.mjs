// contract: v59
// settingsView.mjs — one derived model for Settings → 「Hermes 連線」, so the page cannot say
// 「已設定」 and 「尚未設定」 at the same time.
//
// The defect (card t_926df9c8, v1.0.255 on Windows): the token field carried a *static*
// 「已設定（留空＝保留）」 description while the warning bar, the verdict chip and the profile picker all
// said 「尚未設定 relay token」. Both sentences were true of different things — a hint written for the
// saved-token case, a status describing the empty one — and the operator had no way to tell which
// described the app they were looking at.
//
// The rule enforced here: **one token state, one set of sentences.** `tokenState` is derived once
// from `hasToken` and the unsaved input, and every token-related sentence (the field description, the
// placeholder, the clear button, the profile hint and the verdict message) is read off that one value.
// `assertTokenConsistency()` re-checks the finished model and throws, so a caller cannot build a
// contradictory view even by feeding it contradictory inputs — which is exactly what a stale status
// (code `token_missing` beside a saved token, or `ok` beside no token) is.
//
// Presentation only: no token, no header, no file path, nothing a screenshot could leak. The model
// never reads disk and never calls the network, so it can be rendered by a plain `node` test.
import { CODES, statusMessage } from './hermesConnection.mjs'

/** The one value every token sentence is derived from. */
export const TOKEN_STATES = Object.freeze({
  /** A token is stored in the 0600 file. */
  set: 'set',
  /** The operator typed a token in this session but has not pressed 「儲存」 yet. */
  pending: 'pending',
  /** Nothing stored and nothing typed: Hermes 連線 is disabled. */
  unset: 'unset',
})

/**
 * The field description. `set` keeps the wording the operator already knows; the other two states say
 * what is actually missing, and only one of the three can ever reach the screen.
 */
export const TOKEN_LABEL = Object.freeze({
  [TOKEN_STATES.set]: '已設定（留空＝保留）',
  [TOKEN_STATES.pending]: '尚未儲存 — 按「儲存」後生效',
  [TOKEN_STATES.unset]: '尚未設定 — 貼上 relay token 後按「儲存」',
})

/** What the password field shows while it is empty. Never the stored value, never a prefix of it. */
export const TOKEN_PLACEHOLDER = '貼上 relay token'

/** The verdict sentence for a state the stored `status` cannot speak about. */
export const TOKEN_MESSAGES = Object.freeze({
  [TOKEN_STATES.set]: '已設定 relay token：按「測試連線」確認 relay 接受這個 token。',
  [TOKEN_STATES.pending]: '已輸入 relay token 但尚未儲存：按「儲存」之後 Hermes 連線才會啟用。',
  [TOKEN_STATES.unset]: statusMessage(CODES.token_missing),
})

/**
 * The order the picker needs and cannot state by itself: the <select> is disabled until the relay
 * accepts a token, so "reload the list" fails silently before 儲存. Saying it next to the picker is
 * the whole point of this sentence — the token field is *below* it in the shipped layout.
 */
export const PROFILE_TOKEN_HINT =
  'relay token 未設定：請先在下方「憑證」貼上 token 並按「儲存」，再按「重新載入清單」載入 profile。'

/**
 * Which status codes make a claim *about the token's existence*, and therefore go stale when the
 * token state changes.
 *
 * `token_invalid` is deliberately NOT here. It is a verdict from the relay about the token that was
 * just tested ("HTTP 401 — this token is not accepted"), not a claim that no token exists, and it
 * stays true until the next test regardless of what is stored. S5 (UAT v1.0.261): pressing 測試連線
 * with a wrong token produced a green 《成功》 chip saying 「已設定 relay token：按「測試連線」確認…」
 * because the 401 was rewritten by this very reconciliation — the failure the operator needed to see
 * was replaced by a success sentence. A refusal must never be upgraded.
 */
const TOKEN_STATE_CODES = new Set([CODES.token_missing])

/** Which token state the page is in. Three inputs, one answer, no fourth state. */
export function tokenStateOf ({ hasToken = false, tokenInput = '' } = {}) {
  if (hasToken === true) return TOKEN_STATES.set
  return typeof tokenInput === 'string' && tokenInput.trim().length > 0
    ? TOKEN_STATES.pending
    : TOKEN_STATES.unset
}

/**
 * The verdict, reconciled with the token state.
 *
 * A `token_missing` produced before a save (or before a clear) still names the old token state;
 * showing it beside the new field label is the defect this module exists for. So that one code is
 * *replaced* by the sentence the state owns, and a success verdict beside no token is downgraded —
 * the fail-closed wording always wins. Everything else passes through untouched: a relay verdict
 * (`token_invalid`, `relay_unreachable`, …) says nothing about whether a token exists, and a danger
 * tone is never rewritten into a warning or a success.
 */
function verdictOf (status, state) {
  const code = String(status?.code ?? '')
  const tone = String(status?.tone ?? '')
  const message = String(status?.message ?? '')
  const tokenSet = state === TOKEN_STATES.set
  const staleExistenceClaim = TOKEN_STATE_CODES.has(code)
  const staleSuccess = state !== TOKEN_STATES.set && tone === 'success'
  // A rejection the relay actually returned stays on the page: only an existence claim is stale.
  const rejected = code === CODES.token_invalid && state !== TOKEN_STATES.unset
  if (rejected && !tokenSet) {
    // The token is typed but unsaved: the 401 is about the token that was tested, so it is shown as
    // a failure — with the field label already saying the value is not saved yet.
    return { code, tone: 'danger', message }
  }
  if (!staleExistenceClaim && !staleSuccess) return { code, tone, message }
  return {
    code: tokenSet ? CODES.ok : (staleExistenceClaim ? code : CODES.token_missing),
    tone: tokenSet ? 'success' : 'warning',
    message: TOKEN_MESSAGES[state],
  }
}

/** The chip word — a tone is not self-describing to a screen reader. */
function toneLabelOf (tone) {
  return tone === 'success' ? '成功'
    : tone === 'danger' ? '失敗'
      : tone === 'connecting' ? '連線中'
        : '提示'
}

/**
 * Build the whole page model.
 * @returns {{ token: {state, set, label, placeholder, clearVisible},
 *             profile: {state, hint, hintVisible},
 *             verdict: {code, tone, label, message},
 *             enabled: boolean, alert: {visible, message} }}
 */
export function settingsView ({
  hasToken = false,
  tokenInput = '',
  status = {},
  configured = false,
  profile = '',
  profileState = 'empty',
  profiles = [],
} = {}) {
  const state = tokenStateOf({ hasToken, tokenInput })
  const verdict = verdictOf(status, state)
  const tokenSet = state === TOKEN_STATES.set
  // `configured` is the settings file's answer; it may not disagree with the live token state, so the
  // page is enabled only when both say so. A view is never built from the louder of the two.
  const enabled = configured === true && tokenSet
  const view = {
    token: {
      state,
      set: tokenSet,
      label: TOKEN_LABEL[state],
      placeholder: tokenSet ? TOKEN_LABEL[TOKEN_STATES.set] : TOKEN_PLACEHOLDER,
      clearVisible: tokenSet,
    },
    profile: {
      state: String(profileState ?? 'empty'),
      hint: tokenSet ? '' : PROFILE_TOKEN_HINT,
      hintVisible: !tokenSet,
    },
    verdict: { ...verdict, label: toneLabelOf(verdict.tone) },
    enabled,
    alert: { visible: !enabled, message: verdict.message },
  }
  assertTokenConsistency(view)
  return view
}

/** Every user-visible string in a view, in one list. Nested views are flattened, not stringified. */
export function viewText (view) {
  const out = []
  const walk = value => {
    if (typeof value === 'string') out.push(value)
    else if (Array.isArray(value)) value.forEach(walk)
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk)
  }
  walk(view)
  return out
}

const SET_CLAIM = '已設定'
const UNSET_CLAIM = '尚未設定'

/**
 * The invariant that makes the shipped screenshot impossible:
 *
 *   1. the page never carries both claims;
 *   2. the field description agrees with the state (「已設定」 only when one is stored, no 「已設定」
 *      anywhere otherwise — not in a label, not in a hint, not in the verdict).
 *
 * Throws rather than returning a boolean: a contradictory view must not be renderable at all.
 */
export function assertTokenConsistency (view) {
  const text = viewText(view).join('\n')
  const claimsSet = text.includes(SET_CLAIM)
  const claimsUnset = text.includes(UNSET_CLAIM)
  const state = view?.token?.state
  if (!Object.values(TOKEN_STATES).includes(state)) {
    throw new Error(`settingsView: unknown token state ${JSON.stringify(state)}`)
  }
  if (claimsSet && claimsUnset) {
    throw new Error('settingsView: the page claims both 「已設定」 and 「尚未設定」 for the relay token')
  }
  if (state === TOKEN_STATES.set && !claimsSet) {
    throw new Error('settingsView: a stored token must be described as 「已設定」')
  }
  if (state !== TOKEN_STATES.set && claimsSet) {
    throw new Error(`settingsView: token state ${state} must not render 「已設定」 anywhere`)
  }
  return view
}
