// contract: v62
// rejectionNotice.mjs — what the operator sees when Hermes pushes a command the app refuses.
//
// Agent command path, 2026-12-04. A proposal whose target was not in the allowlist was rejected by
// `relayWork` back to the relay and nothing was shown in the window: the PM saw
// `target_not_allowed: local:22 not in SMARTSSH_ALLOWED_TARGETS (allowlist_empty)` and the operator
// saw no bar, no toast and no reason. That is a silent refusal, and a silent refusal is
// indistinguishable from "the app is broken".
//
// One function builds the whole notice so the template cannot paraphrase it into something
// contradictory: the sentence, the target, and the one action that fixes it (add this target to the
// allowlist). `canAdd` is false when the target itself is unreadable — offering "加入允許" for a
// target nobody can name would be a button that cannot work.
import { DENY_EMPTY, DENY_INVALID, DENY_TARGET, describeTarget, normalizeTarget } from './allowlist.mjs'

export const NOTICE_CODES = Object.freeze([DENY_EMPTY, DENY_TARGET, DENY_INVALID])

const nonempty = value => typeof value === 'string' && value.trim().length > 0

/**
 * The notice for a refusal, or `null` when this refusal is not an allowlist one.
 * @param {{reason?: string, target?: any, message?: string, proposalId?: string}} event
 * @returns {null|{visible: true, code: string, severity: string, title: string, message: string,
 *                 detail: string, addLabel: string, dismissLabel: string, canAdd: boolean,
 *                 line: string, target: string, proposalId: string}}
 */
export function rejectionNotice ({ reason, target, message, proposalId } = {}) {
  const code = NOTICE_CODES.includes(reason) ? reason : ''
  if (code.length === 0) return null
  const normalized = normalizeTarget(target ?? {})
  const asked = normalized.ok ? describeTarget(normalized.target) : ''
  const detail = nonempty(message) ? message.trim() : ''
  const why = code === DENY_EMPTY
    ? '允許清單是空的'
    : (code === DENY_INVALID ? '目標格式無法解析' : '不在允許清單內')
  return {
    visible: true,
    code,
    severity: 'warning',
    title: '已拒絕 Hermes 推來的命令',
    // The exact sentence the card asks for: which target, and that it was refused.
    message: `目標 ${asked || '（無法識別）'} 不在允許清單，已拒絕（${why}）。`,
    detail,
    addLabel: '加入允許',
    dismissLabel: '關閉',
    canAdd: normalized.ok,
    line: normalized.ok ? settingsLineFor(normalized.target) : '',
    // The machine-readable target, so a caller can add it without re-parsing the display line.
    targetValue: normalized.ok ? { host: normalized.target.host, port: normalized.target.port, user: normalized.target.user } : null,
    target: asked,
    proposalId: nonempty(proposalId) ? proposalId : '',
  }
}

/** `host:port[:user]` as the Settings page stores it. */
export function settingsLineFor (target) {
  const normalized = normalizeTarget(target ?? {})
  if (!normalized.ok) return ''
  const { host, port, user } = normalized.target
  return `${host}:${port}${user ? `:${user}` : ''}`
}

/**
 * The notice after 「加入允許」 could not be applied because the environment variable locks the
 * list. It stays visible and says why, instead of disappearing as if the click had worked.
 */
export function lockedNotice (notice, { envName } = {}) {
  if (!notice) return null
  return {
    ...notice,
    canAdd: false,
    title: '無法加入允許清單',
    message: notice.message,
    detail: `${envName || 'SMARTSSH_ALLOWED_TARGETS'} 有值，清單由環境變數鎖定（唯讀）；請在環境變數加入 ${notice.line} 後重新啟動。`,
    addLabel: '加入允許',
  }
}
