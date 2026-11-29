// contract: v59
// smartssh/verify/docs-windows-chrome.test.mjs — the Windows 11 chrome spec is a contract, not prose.
//
// `smartssh/docs/windows-chrome.md` is the only place a UI change can be justified, so the file has to
// stay machine-checkable. This suite pins four things:
//   1. the file exists, is non-empty UTF-8 without a BOM;
//   2. every required `## <heading>` appears exactly once (a duplicate would hide the real section,
//      because a markdown reader keeps the last one);
//   3. every section carries at least one substantive line (> 40 characters, not a heading, not a
//      table separator) — a heading with an empty body is a placeholder, not a spec;
//   4. `## Decisions` lists at least five `- ` decisions, because "one decision + one reason" is the
//      unit this document trades in.
//
// The mutants at the bottom take the REAL document text, remove a heading / thin a section / drop the
// decisions to four, and require the same checker to go red. A checker that cannot fail on a missing
// heading proves nothing about the shipped file.
//
// Why the CRLF fold: the Windows runner checks out CRLF while the Linux host has LF, and every
// assertion here is about markdown tokens, never byte layout.

import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const DOC_PATH = join(REPO_ROOT, 'smartssh', 'docs', 'windows-chrome.md')

/** The seven headings the card names; order here is the order a reader expects them in the file. */
const REQUIRED_HEADINGS = [
  'Title bar',
  'Mica / Acrylic',
  'Dark / Light',
  'Tray',
  'Window state',
  'Decisions',
  'Out of scope',
]

/** A line shorter than this is a label, not a specification: `> 40` is the contract's wording. */
const SUBSTANTIVE_CHARS = 40
const MIN_DECISIONS = 5

/** Fold CRLF so the Windows runner and the Linux host read the same text. */
function normalise (markdown) {
  return markdown.replace(/\r\n/g, '\n')
}

/**
 * Split a markdown document into its level-2 sections.
 *
 * Fenced code blocks are honoured: a `## Tray` inside a ``` fence is sample text, not a heading, and
 * must not be able to satisfy the contract on its own.
 */
function splitSections (markdown) {
  const sections = []
  let current = null
  let fenced = false
  const lines = normalise(markdown).split('\n')
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced
    }
    const heading = fenced ? null : /^## +(.+?) *$/.exec(line)
    if (heading) {
      current = { title: heading[1], line: index + 1, lines: [] }
      sections.push(current)
      continue
    }
    if (current) {
      current.lines.push(line)
    }
  }
  return sections
}

/**
 * "Real content" has to mean something a script can test: a non-blank line that is not a heading,
 * not a horizontal rule / table separator, and longer than SUBSTANTIVE_CHARS characters.
 */
function isSubstantive (line) {
  const trimmed = line.trim()
  if (trimmed.length <= SUBSTANTIVE_CHARS) return false
  if (trimmed.startsWith('#')) return false
  if (/^\|?[\s:|-]+\|?$/.test(trimmed)) return false
  return true
}

function decisionsOf (section) {
  return section.lines.map(line => line.trim()).filter(line => line.startsWith('- '))
}

/** The whole contract, in one function, so the mutants below exercise the shipped checks. */
function assertChromeSpec (markdown, label = 'windows-chrome.md') {
  const sections = splitSections(markdown)

  for (const title of REQUIRED_HEADINGS) {
    const matches = sections.filter(section => section.title === title)
    assert.equal(matches.length, 1, `${label}: expected exactly one "## ${title}" heading, found ${matches.length}`)
  }

  for (const title of REQUIRED_HEADINGS) {
    const section = sections.find(s => s.title === title)
    const substantive = section.lines.filter(isSubstantive)
    assert.ok(
      substantive.length >= 1,
      `${label}: "## ${title}" (line ${section.line}) has no substantive line (> ${SUBSTANTIVE_CHARS} chars)`,
    )
  }

  const decisions = decisionsOf(sections.find(s => s.title === 'Decisions'))
  assert.ok(
    decisions.length >= MIN_DECISIONS,
    `${label}: "## Decisions" needs at least ${MIN_DECISIONS} "- " entries, found ${decisions.length}`,
  )
}

function readDoc () {
  return normalise(readFileSync(DOC_PATH, 'utf8'))
}

/* ------------------------------------------------------------------ the shipped document */

test('the spec exists and is non-empty UTF-8 without a BOM', () => {
  const stat = statSync(DOC_PATH)
  assert.ok(stat.isFile(), 'smartssh/docs/windows-chrome.md must be a regular file')
  assert.ok(stat.size > 0, 'smartssh/docs/windows-chrome.md must not be empty')
  const bytes = readFileSync(DOC_PATH)
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'document must not start with a UTF-8 BOM')
})

test('every required heading appears exactly once', () => {
  assertChromeSpec(readDoc())
})

test('every section carries at least one substantive line', () => {
  const sections = splitSections(readDoc())
  for (const title of REQUIRED_HEADINGS) {
    const section = sections.find(s => s.title === title)
    const long = section.lines.map(line => line.trim()).filter(isSubstantive)
    assert.ok(long.length >= 1, `"## ${title}" has no line longer than ${SUBSTANTIVE_CHARS} chars`)
    assert.ok(long.some(line => /[A-Za-z\u4e00-\u9fff]/.test(line)), `"## ${title}" content must actually say something`)
  }
})

test('Decisions lists at least five one-line decisions', () => {
  const decisions = decisionsOf(splitSections(readDoc()).find(s => s.title === 'Decisions'))
  assert.ok(decisions.length >= MIN_DECISIONS, `found ${decisions.length} decisions`)
  for (const decision of decisions) {
    // A decision is a sentence with a reason, not a bare label.
    assert.ok(decision.length > 40, `decision too short to carry a reason: ${decision}`)
    assert.ok(/[：:]/.test(decision), `decision must name the decision and its reason: ${decision}`)
  }
})

/* ------------------------------------------------------- mutants: the checker has to go red */
// Each mutant works on a copy of the SHIPPED text, so a passing mutant means the real document is
// being checked, not a hand-written fixture.

test('mutant: removing any required heading turns the check red', () => {
  const original = readDoc()
  for (const title of REQUIRED_HEADINGS) {
    const lines = original.split('\n')
    const index = lines.findIndex(line => new RegExp(`^## +${title.replace(/[/.*+?^${}()|[\]\\]/g, '\\$&')} *$`).test(line))
    assert.notEqual(index, -1, `mutant setup: "## ${title}" not found in the shipped document`)
    const mutated = [...lines.slice(0, index), ...lines.slice(index + 1)].join('\n')
    assert.notEqual(mutated, original, `mutant setup: removing "## ${title}" changed nothing`)
    assert.throws(() => assertChromeSpec(mutated, `mutant/no-${title}`), `removing "## ${title}" must fail the check`)
  }
})

test('mutant: thinning a section to a stub turns the check red', () => {
  const original = readDoc()
  const lines = original.split('\n')
  for (const title of REQUIRED_HEADINGS) {
    const start = lines.findIndex(line => line.trim() === `## ${title}`)
    assert.notEqual(start, -1, `mutant setup: "## ${title}" not found`)
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (/^## +/.test(lines[i])) { end = i; break }
    }
    const mutated = [...lines.slice(0, start + 1), 'TODO', ...lines.slice(end)].join('\n')
    assert.throws(() => assertChromeSpec(mutated, `mutant/stub-${title}`), `stubbing "## ${title}" must fail the check`)
  }
})

test('mutant: four decisions turn the check red', () => {
  const original = readDoc()
  const lines = original.split('\n')
  const start = lines.findIndex(line => line.trim() === '## Decisions')
  assert.notEqual(start, -1, 'mutant setup: "## Decisions" not found')
  let kept = 0
  const mutated = lines.map((line, index) => {
    if (index <= start) return line
    if (/^## +/.test(line)) return line
    if (line.trim().startsWith('- ')) {
      kept += 1
      if (kept <= MIN_DECISIONS - 1) return line
      return null
    }
    return line
  }).filter(line => line !== null).join('\n')
  assert.throws(() => assertChromeSpec(mutated, 'mutant/four-decisions'), 'only four decisions must fail the check')
})

test('mutant: a duplicate heading turns the check red', () => {
  const original = readDoc()
  const mutated = original.replace('## Tray', '## Tray\n\n## Tray')
  assert.notEqual(mutated, original, 'mutant setup: duplicate insertion changed nothing')
  assert.throws(() => assertChromeSpec(mutated, 'mutant/duplicate-tray'), 'a duplicated "## Tray" must fail the check')
})

test('mutant: a heading that exists only inside a code fence does not count', () => {
  const withFence = `# demo\n\n\`\`\`md\n## Title bar\n## Mica / Acrylic\n## Dark / Light\n## Tray\n## Window state\n## Decisions\n## Out of scope\n\`\`\`\n`
  assert.throws(() => assertChromeSpec(withFence, 'mutant/fenced-only'), 'fenced headings must not satisfy the contract')
})
