// contract: v57
// SmartSSH settler — pure, clock-injected. No xterm, no timers.
// Two gates after a feed: (a) output must have come back, (b) a token-terminated line
// must have been rendered. Only then does the quiet window decide.
import { GATE } from './gate.mjs'

export function createSettler ({ quietMs = 150 } = {}) {
  let feedAt = null
  let lastOutputAt = -Infinity
  let sawOutputAfterFeed = false
  let sawPromptAfterFeed = false

  function onFeed (ts) {
    feedAt = ts
    sawOutputAfterFeed = false
    sawPromptAfterFeed = false
  }

  function onOutput (ts, { promptLine = false } = {}) {
    lastOutputAt = ts
    if (feedAt === null) {
      if (promptLine) sawPromptAfterFeed = true
      return
    }
    if (ts >= feedAt) {
      sawOutputAfterFeed = true
      if (promptLine) sawPromptAfterFeed = true
    }
  }

  const onPromptLine = ts => onOutput(ts, { promptLine: true })

  // A prompt line the caller can SEE on this tick, independent of the output digest. The prompt may
  // have been drawn while the token was untrusted (or while the gate was otherwise dirty) and the
  // flip to clean moves no pixels; a digest-only observer then never records it. This proves gate
  // (b) and nothing else: `lastOutputAt` is deliberately untouched, or a static clean screen would
  // hold the quiet window open for ever, and gate (a) is unaffected, so a prompt that was already
  // on screen before the feed can never stand in for the echo coming back.
  function notePrompt (ts) {
    if (feedAt === null) return
    if (ts >= feedAt) sawPromptAfterFeed = true
  }

  function evaluate (ts, gate) {
    if (gate.gate !== GATE.CLEAN) return gate
    if (feedAt !== null) {
      if (!sawOutputAfterFeed) return { gate: GATE.SETTLING, reason: 'awaiting_echo' }
      if (!sawPromptAfterFeed) return { gate: GATE.SETTLING, reason: 'no_prompt_line' }
    }
    if (ts - lastOutputAt < quietMs) return { gate: GATE.SETTLING, reason: 'output_active' }
    return { gate: GATE.CLEAN, reason: 'clean' }
  }

  const reset = () => { feedAt = null; lastOutputAt = -Infinity; sawOutputAfterFeed = false; sawPromptAfterFeed = false }
  const state = () => ({ feedAt, lastOutputAt, sawOutputAfterFeed, sawPromptAfterFeed })

  return { onFeed, onOutput, onPromptLine, notePrompt, evaluate, reset, state }
}
