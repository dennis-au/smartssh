import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { listHermesProfiles, profilesResult } from './profileList.mjs'
import { badRequest, error } from './response.mjs'
import { createStore } from './state.mjs'

let createDevFault
if (process.env.RELAY_DEV === '1') {
  ({ createDevFault } = await import('./devFault.mjs'))
}

// The app calls this relay from an Electron renderer (a page origin, not curl), so every response
// needs CORS metadata or the browser throws the body away. The bearer token is the actual control —
// CORS only decides whether the *page* may read the answer — so any origin may read it, and a
// preflight is answered before auth because a preflight never carries the Authorization header.
export const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, idempotency-key',
  'Access-Control-Max-Age': '600',
})

function send (res, { status, body, headers }) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...headers })
  res.end(JSON.stringify(body))
}

async function readBody (req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) return body
  } catch {
    // Invalid JSON and non-object bodies share the same error.
  }
}

export function createRelay ({ store = createStore() } = {}) {
  const token = process.env.RELAY_TOKEN
  const expected = token ? Buffer.from(`Bearer ${token}`) : undefined
  const faults = createDevFault?.()

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        req.resume()
        res.writeHead(204, CORS_HEADERS)
        return res.end()
      }
      const auth = Buffer.from(req.headers.authorization ?? '')
      if (!expected || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
        req.resume()
        return send(res, error(401, 'token_invalid'))
      }

      const queryIndex = req.url.indexOf('?')
      const path = queryIndex === -1 ? req.url : req.url.slice(0, queryIndex)
      const query = new URLSearchParams(queryIndex === -1 ? '' : req.url.slice(queryIndex + 1))
      if (faults && await faults.intercept(path, res, send)) {
        req.resume()
        return
      }
      const tab = /^\/v1\/tabs\/([^/]+)\/context$/.exec(path)
      const heartbeat = /^\/v1\/tabs\/([^/]+)\/heartbeat$/.exec(path)
      const inbox = /^\/v1\/inbox\/([^/]+)$/.exec(path)
      const proposal = /^\/v1\/proposal\/([^/]+)$/.exec(path)
      const reject = /^\/v1\/proposal\/([^/]+)\/reject$/.exec(path)
      if (req.method === 'GET' && path === '/v1/tabs') return send(res, store.listTabs())
      // The app's profile picker asks the relay which Hermes profiles exist. Names only, and it is
      // behind the same bearer check as every other route: the picker holds the token before it holds
      // a profile (that is the order the two are entered in).
      if (req.method === 'GET' && path === '/v1/profiles') return send(res, profilesResult(listHermesProfiles()))
      if (req.method === 'GET' && tab) {
        // `include=text` is the only route allowed to carry terminal text; everything else is
        // counters. A body that carries text is never cached, so the header is explicit here.
        if (query.get('include') === 'text') {
          return send(res, { ...store.readContextText(tab[1], { session_id: query.get('session_id') ?? undefined }),
            headers: { 'Cache-Control': 'no-store' } })
        }
        return send(res, store.getContext(tab[1]))
      }
      if (req.method === 'GET' && inbox) return send(res, store.inbox(inbox[1]))
      if (req.method === 'GET' && proposal) return send(res, store.getProposal(proposal[1]))

      if (req.method === 'POST') {
        let handle
        if (path === '/v1/tabs') handle = store.registerTab
        else if (path === '/v1/context.push') handle = store.pushContext
        else if (path === '/v1/context.request') handle = store.createContextRequest
        else if (heartbeat) handle = body => store.heartbeatTab({ ...body, tab_id: heartbeat[1] })
        else if (path === '/v1/proposal') handle = store.createProposal
        else if (reject) handle = body => store.reject(reject[1], body)
        else if (path === '/v1/command.dispatch') handle = body => store.dispatch(body, req.headers['idempotency-key'])
        else if (path === '/__fault' && faults) handle = faults.arm
        if (handle) {
          const body = await readBody(req)
          if (body) return send(res, handle(body))
          // A heartbeat has no required body field: an empty body is still a valid beat.
          if (heartbeat) return send(res, store.heartbeatTab({ tab_id: heartbeat[1] }))
          return send(res, badRequest())
        }
      }
      req.resume()
      send(res, error(404, 'not_found'))
    } catch {
      if (!res.destroyed && !res.headersSent) send(res, error(500, 'internal_error'))
      else if (!res.destroyed) res.destroy()
    }
  })
  // A closed relay owes nothing to the prune sweep: stop it, so a test that closes the server can
  // exit without waiting on a timer (the timer is unref'd, this is belt and braces).
  server.on('close', () => store.stopSweep?.())
  return server
}
