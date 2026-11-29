// contract: v54
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const ARMED_API = 'setSmartSSHProposalToken'

export function countArmedCases (metrics) {
  return Array.isArray(metrics?.cases) ? metrics.cases.filter(c => c?.trustVisible?.armed === true).length : 0
}

export function armedWaiverReason (metrics) {
  const waiver = metrics?.armedWaived
  if (!waiver || typeof waiver !== 'object') return ''
  const proto = Object.getPrototypeOf(waiver)
  if (Array.isArray(waiver) || (proto !== Object.prototype && proto !== null)) return ''
  return typeof waiver.reason === 'string' ? waiver.reason.trim().replace(/\s+/g, ' ') : ''
}

export function armedCoverageLine (metrics, capability = {}) {
  const count = countArmedCases(metrics)
  const total = Array.isArray(metrics?.cases) ? metrics.cases.length : 0
  const prefix = `armed coverage: ${count}/${total} cases armed`
  if (count > 0) return `${prefix} (armed>=1 required)`
  const reason = armedWaiverReason(metrics)
  if (reason) return `${prefix} (explicitly waived:${reason})`
  const evidence = capability.supported === true && capability.evidence?.[0]
  const why = evidence
    ? `the product exposes ${ARMED_API} (${evidence.file}:${evidence.line} ${evidence.kind}) but 0 of ${total} cases are armed; add an armed case or set armedWaived.reason`
    : 'every case is unarmed and armedWaived.reason is not set'
  const malformed = Object.hasOwn(metrics ?? {}, 'armedWaived') ? ' (armedWaived carries no non-empty reason)' : ''
  return `${prefix} (armed>=1 required) no armed case: ${why.replace(/[\r\n\u2028\u2029]+/g, ' ')}${malformed}`
}

export function judgeArmedCoverage (metrics, capability = {}) {
  return {
    name: 'armed coverage is exercised (>=1 armed case or an explicit waiver)',
    status: countArmedCases(metrics) > 0 || armedWaiverReason(metrics) ? 'PASS' : 'FAIL',
    detail: armedCoverageLine(metrics, capability),
  }
}

const skippedDirs = new Set(['node_modules', '.git', '.worktrees', 'dist', 'out', 'build', 'coverage'])
// A test fixture that merely mentions the API is not product surface: only shipped code proves the
// product exposes an armed path, otherwise the judge would quote its own test file as evidence.
const testFile = /\.(?:test|spec)\.[cm]?[jt]s$/

export function detectArmedCapability (repoRoot) {
  const evidence = []
  function walk (dir, relativeDir) {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      const file = `${relativeDir}/${entry.name}`
      if (entry.isDirectory() && !skippedDirs.has(entry.name)) {
        walk(fullPath, file)
      } else if (entry.isFile() && /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry.name) && !testFile.test(entry.name)) {
        let lines
        try { lines = readFileSync(fullPath, 'utf8').split(/\r\n?|\n/) } catch { continue }
        for (const [index, line] of lines.entries()) {
          const kind = /\.setSmartSSHProposalToken\s*\(/.test(line) ? 'caller'
            : /(^|[^\w.])setSmartSSHProposalToken\s*\(/.test(line) ? 'declaration' : null
          if (kind) evidence.push({ file, line: index + 1, kind })
        }
      }
    }
  }
  for (const subtree of ['smartssh', 'tabby-terminal/src', 'tabby-ssh/src', 'app']) {
    try {
      let dir = repoRoot
      for (const part of subtree.split('/')) {
        dir = join(dir, part)
        if (!lstatSync(dir).isDirectory()) { dir = null; break }
      }
      if (dir) walk(dir, subtree)
    } catch { /* unreadable or missing subtree */ }
  }
  evidence.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)
  return { supported: evidence.length > 0, evidence: evidence.slice(0, 20) }
}
