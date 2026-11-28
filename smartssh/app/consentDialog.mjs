// contract: v59

/**
 * The app-side `confirmText` port that createRelayWork() asks before any terminal text may leave
 * this machine (contract v3).
 *
 * It lives here, apart from the Angular modal, so the decision rule is runnable in node: relayWork
 * can only prove that the port is asked, this module proves what a dialog answer turns into.
 *
 * Rules, all fail-closed and identical to askConsent() on the other side of the port:
 *   - only the literal `true` (which the modal closes with on 「允許讀取一次」) is consent;
 *   - a missing opener — headless, a window that never mounted, no injectable modal service — is a
 *     decline, never an implicit allow;
 *   - a thrown dialog, a dismissal (Esc / close box), or any other answer is a decline.
 */
export function createConfirmText ({ open } = {}) {
  /**
   * @param {{ request_id?: string, prompt?: object }} request — what relayWork asks for: the relay's
   *   request id (for the audit trail only) and the already-frozen consentPrompt() copy.
   * @returns {Promise<boolean>} `true` only for an explicit allow.
   */
  return async function confirmText (request = {}) {
    if (typeof open !== 'function') {
      return false
    }
    let answer
    try {
      answer = await open({ request_id: request?.request_id, prompt: request?.prompt })
    } catch {
      return false
    }
    return answer === true ? true : false
  }
}
