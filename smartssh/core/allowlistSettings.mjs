// contract: v62
// allowlistSettings.mjs — the operator's allowlist as the Settings page edits it.
//
// Agent command path, 2026-12-04 (VM 210 / user's own Windows box): the allowlist could only be set
// through the SMARTSSH_ALLOWED_TARGETS environment variable, and an unset variable means "deny every
// target". A shipped app opened with no environment therefore refused every proposal silently — the
// bar never mounted and the operator could not even tell that a command had been pushed.
//
// Two rules shape this module:
//
//   1. **Settings is the only place a human configures the list.** `parseAllowlist()` in
//      `allowlist.mjs` is the wire-format reader; this module is what the page and the shipped tab
//      read. One line is one target (`host:port[:user]`), and a line that does not parse is
//      reported *per line* with its own reason — never dropped, never skipped.
//   2. **An environment variable, when set, wins and is read-only.** `SMARTSSH_ALLOWED_TARGETS` is
//      kept for automation; the page shows the same text and marks it locked. With no variable the
//      saved text is the whole policy, so the app is fully usable with no environment at all.
//
// Nothing here decides whether a target is allowed — `checkTarget()` does that. This module only
// answers "which raw list is in force" and "does what the operator typed parse".
import { ALLOWLIST_ENV, checkTarget, describeTarget, normalizeTarget, parseAllowlist } from './allowlist.mjs'

export const SOURCE_SETTINGS = 'settings'
export const SOURCE_ENV = 'env'

/** The sentence the page shows when nothing is allowed — the reason the bar never appears. */
export const EMPTY_ALLOWLIST_WARNING = '未設定任何目標 — Hermes 無法送出任何命令。'

const text = value => (typeof value === 'string' ? value : '')

/** One target per line. Blank lines are formatting, not entries. */
export function splitAllowlistLines (raw) {
  return text(raw)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
}

/** `host:port[:user]` — the form the page stores and the allowlist reads. */
export function settingsLine (target) {
  const norm = normalizeTarget(target ?? {})
  if (!norm.ok) return ''
  const { host, port, user } = norm.target
  return `${host}:${port}${user ? `:${user}` : ''}`
}

/**
 * Validate one typed line.
 *
 * A line may hold exactly one target: a comma would be two, and silently keeping the first is how a
 * typo becomes a policy. `ok:false` carries the reason so the page can print it in red.
 * @returns {{text: string, ok: boolean, reason: string, target: object|null}}
 */
export function validateAllowlistLine (line) {
  const raw = text(line).trim()
  if (raw.length === 0) return { text: raw, ok: false, reason: 'empty', target: null }
  const parsed = parseAllowlist(raw)
  if (parsed.invalid.length > 0) {
    return { text: raw, ok: false, reason: parsed.invalid[0].why, target: null }
  }
  if (parsed.entries.length !== 1) {
    return { text: raw, ok: false, reason: 'one_target_per_line', target: null }
  }
  return { text: raw, ok: true, reason: '', target: parsed.entries[0] }
}

/**
 * Normalise what is stored: one target per line, no blank lines, order and duplicates kept as
 * typed. It never removes a line it cannot read — dropping an invalid entry would be exactly the
 * silent behaviour this card forbids; the page refuses to save while any line is red.
 */
export function normalizeAllowlistText (raw) {
  return splitAllowlistLines(raw).join('\n')
}

/**
 * Which raw list is in force, and may the page edit it?
 *
 * A non-blank environment variable is the whole policy (`locked: true`, `editable: false`);
 * otherwise the saved Settings text is.
 * @returns {{raw: string, source: string, locked: boolean, editable: boolean}}
 */
export function effectiveAllowlist ({ stored = '', env = '' } = {}) {
  const fromEnv = text(env).trim()
  if (fromEnv.length > 0) {
    return { raw: fromEnv, source: SOURCE_ENV, locked: true, editable: false }
  }
  return { raw: normalizeAllowlistText(stored), source: SOURCE_SETTINGS, locked: false, editable: true }
}

/**
 * The whole page model for 「允許的目標」.
 *
 * `text` is what the textarea holds: the environment's list when it is locked, otherwise the typed
 * text. Every sentence is derived here so the template cannot invent a second, contradictory one.
 */
export function allowlistView ({ text: typed = '', env = '' } = {}) {
  const effective = effectiveAllowlist({ stored: typed, env })
  const locked = effective.locked
  const shown = locked ? effective.raw.replace(/,/g, '\n') : normalizeAllowlistText(typed)
  const lines = splitAllowlistLines(shown).map(validateAllowlistLine)
  const invalid = lines.filter(line => !line.ok)
  const entries = lines.filter(line => line.ok).map(line => line.target)
  const empty = entries.length === 0
  return {
    source: effective.source,
    locked,
    editable: !locked,
    text: shown,
    lines: lines.map((line, index) => ({
      index,
      text: line.text,
      ok: line.ok,
      reason: line.reason,
      // The one sentence a red line shows. `one_target_per_line` is its own explanation.
      problem: line.ok
        ? ''
        : (line.reason === 'one_target_per_line'
            ? '一行只能有一個目標'
            : `無法解析（${line.reason}）`),
    })),
    entries,
    invalidCount: invalid.length,
    hasInvalid: invalid.length > 0,
    empty,
    emptyWarning: empty ? EMPTY_ALLOWLIST_WARNING : '',
    invalidMessage: invalid.length > 0
      ? `有 ${invalid.length} 行格式不合法（已標紅）；修正後才可儲存，不會被靜默丟棄。`
      : '',
    label: locked ? '允許的目標（由環境變數鎖定，唯讀）' : '允許的目標',
    lockedMessage: locked
      ? `${ALLOWLIST_ENV} 有值，清單以環境變數為準且唯讀；要改用 Settings 管理請先移除該環境變數。`
      : '',
    hint: '一行一個 host:port[:user]（省略 port＝22）。只有清單內的目標可以接受 Hermes 推來的命令。',
    format: 'host:port[:user]',
    countLabel: empty ? '' : `已允許 ${entries.length} 個目標`,
  }
}

/**
 * Add one target to the stored text, keeping it newline-separated and free of duplicates.
 * The returned text is what the page saves; a target already present changes nothing.
 */
export function addTargetToText (raw, target) {
  const line = settingsLine(target)
  if (line.length === 0) return normalizeAllowlistText(raw)
  const lines = splitAllowlistLines(raw)
  const already = lines.some(existing => {
    const verdict = checkTarget(existing, normalizeTarget(target ?? {}).target ?? {})
    return verdict.allowed
  })
  if (already) return lines.join('\n')
  return [...lines, line].join('\n')
}

/** A one-line description for a log line or a notice — never a credential. */
export function describeAllowlist ({ stored = '', env = '' } = {}) {
  const effective = effectiveAllowlist({ stored, env })
  const parsed = parseAllowlist(effective.raw)
  return {
    source: effective.source,
    locked: effective.locked,
    count: parsed.entries.length,
    invalid: parsed.invalid.length,
    targets: parsed.entries.map(entry => describeTarget(entry)),
  }
}
