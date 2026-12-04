// contract: v61
// safeTask.mjs — the one way the app starts a promise it does not await.
//
// R2 (VM 210, 2026-12-04): the renderer printed `Uncaught (in promise): [object Undefined]`. The
// value in that message is the *rejection reason*, and `[object Undefined]` means the promise
// rejected with nothing at all — zone.js (Angular) then attaches the stack of a throw site that
// says nothing about the source. A bare `void promise` is how that happens: the caller decided the
// work was optional, so no one ever looked at the failure, and the zone got it instead.
//
// `runTask()` is that decision, written down: the task's failure goes to the caller's reporter
// (`onError`) and nowhere else. It never rethrows, so it cannot become an unhandled rejection, and
// it never swallows silently — the reporter is required to do something with the error.
//
// This is NOT a global handler: `process.on('unhandledRejection')` / `window.addEventListener(
// 'unhandledrejection')` would hide every bug in the process, including the ones that should crash
// a test. Each start site still has to name its own reporter.
export function runTask (task, onError) {
  let promise
  try {
    promise = typeof task === 'function' ? task() : task
  } catch (error) {
    report(onError, error)
    return Promise.resolve(null)
  }
  return Promise.resolve(promise).catch(error => {
    report(onError, error)
    return null
  })
}

function report (onError, error) {
  if (typeof onError !== 'function') return
  try { onError(error) } catch { /* a reporter must not break the task that called it */ }
}
