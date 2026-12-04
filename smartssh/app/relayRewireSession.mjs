// contract: v61
// relayRewireSession.mjs — what a running tab does while the saved connection is being replaced.
//
// The hub (relayRewire.mjs) decides WHEN; this module fixes the ORDER the tab must follow, because
// each step is a shipped defect if it is skipped:
//
//   detach  -> stop the old client's poll (supervisor, inbox poll, pusher, heartbeat) first
//   reset   -> throw away the old prompt tracking (arm flag + samples) and the proposal identity,
//              so an answer that belongs to the OLD relay can never arm a tab on the new one
//   attach  -> build the new client, register every live tab on it and push its context once
//
// The order is the reason this is a module and not three lines inside the component: a test can drive
// it with a fake tab and prove that "rebuild but keep the samples" and "rebuild without stopping the
// old poll" are both impossible.
import { rewireChip } from './relayRewire.mjs'

/**
 * @param {object} options
 * @param {{subscribe: Function}} options.hub
 * @param {(event: object) => void} [options.detach]        stop the old client (poll/timers) here
 * @param {(config: object, event: object) => void} [options.attach]  build + register on the new client
 * @param {(event: object) => void} [options.resetPrompt]   clear arm flag, samples, proposal ids
 * @param {(chip: object) => void} [options.onState]        one writer for the chip (never a literal)
 */
export function createRewireSession ({ hub, detach, attach, resetPrompt, onState, logger } = {}) {
  if (typeof hub?.subscribe !== 'function') {
    throw new Error('createRewireSession requires a hub with subscribe()')
  }
  let attached = 0
  let detached = 0
  let resets = 0
  let reported = 'idle'

  const report = (state, detail = {}) => {
    const relayUrl = typeof detail.relayUrl === 'string' ? detail.relayUrl : ''
    const reason = typeof detail.reason === 'string' ? detail.reason : ''
    const chip = rewireChip({ state, reason, relayUrl })
    reported = chip.state
    // `relayUrl` rides along so the tab's status bar / chip can name the relay being described.
    try { onState?.({ ...chip, relayUrl, reason }) } catch (error) { /* the chip must not break the rewire */ }
    return chip
  }

  const call = (fn, event, label) => {
    try {
      fn?.(event)
    } catch (error) {
      try { logger?.(`SmartSSH rewire ${label} failed: ${error?.message ?? String(error)}`) } catch { /* ignore */ }
    }
  }

  const unsubscribe = hub.subscribe(event => {
    const type = event?.type
    if (type === 'detach') {
      // No reset before the stop: a queued old-relay answer landing during reset would re-arm.
      call(detach, event, 'detach')
      detached += 1
      call(resetPrompt, event, 'reset')
      resets += 1
      // A cleared token has no relay to reconnect to: say 「未設定」 rather than 「重連中」.
      report(event?.config === null ? 'idle' : 'connecting', { relayUrl: event?.baseUrl })
      return
    }
    if (type === 'attach') {
      // `attach` receives the config (URL + non-enumerable token), never the event envelope.
      call(attach, event?.config ?? event, 'attach')
      attached += 1
      report('online', { relayUrl: event?.config?.baseUrl ?? event?.baseUrl })
      return
    }
    if (type === 'error') {
      report('error', { reason: event?.reason, relayUrl: event?.baseUrl })
      return
    }
    if (type === 'state') {
      // `idle` is the hub's "never used" state (also emitted to a late subscriber): it describes no
      // relay, so it must not overwrite the chip of a tab that is already connected.
      if (String(event?.state ?? 'idle') === 'idle') return
      report(String(event.state), { reason: event?.reason, relayUrl: event?.baseUrl })
    }
  })

  return {
    unsubscribe,
    /** For tests and diagnostics: how many times each phase actually ran. */
    counters: () => ({ attached, detached, resets, reported }),
    state: () => reported,
  }
}
