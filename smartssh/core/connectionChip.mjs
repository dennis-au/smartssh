// contract: v60
// connectionChip.mjs — the relay connection chip's text and tone, in one place.
//
// UAT v1.0.256 I1: when the relay went away the tab silently became an orphan; there was no chip to
// say the connection was gone, and nothing turned green again when the relay came back. The
// supervisor (app/relaySupervisor.mjs) owns the state; this module owns the words, so the chip
// cannot claim `online` while the supervisor is retrying.
export const CONNECTION_STATES = Object.freeze(['connecting', 'online', 'offline', 'unconfigured'])

const CHIPS = Object.freeze({
  connecting: { tone: 'connecting', label: '連線中…' },
  online: { tone: 'online', label: '連線：正常' },
  offline: { tone: 'offline', label: '離線：relay 中斷' },
  unconfigured: { tone: 'off', label: '未設定 relay' },
})

/**
 * @param {{state?: string, cause?: string, relayUrl?: string}} input
 *   `relayUrl` is the endpoint the app is ACTUALLY using (F1): without it the chip cannot say which
 *   relay it is describing, and a rewire would leave the old URL on screen.
 *   `cause` is the machine reason (`token`, `network`, …) a red chip shows.
 * @returns {{state: string, tone: string, label: string, offline: boolean, online: boolean}}
 */
export function connectionChip ({ state = 'connecting', cause = '', relayUrl = '' } = {}) {
  const safe = CONNECTION_STATES.includes(state) ? state : 'offline'
  const chip = CHIPS[safe]
  let label = chip.label
  if (safe === 'offline' && typeof cause === 'string' && cause.trim().length > 0) {
    label = `${label}（${cause.trim()}）`
  }
  let host = ''
  try {
    host = new URL(String(relayUrl)).host
  } catch {
    host = ''
  }
  if (host) {
    label = `${label} · ${host}`
  }
  return { state: safe, tone: chip.tone, label, offline: safe === 'offline', online: safe === 'online' }
}
