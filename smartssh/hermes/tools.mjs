// contract: v58
// tools.mjs — the tool surface Hermes exposes for one named profile.
//
// Every tool takes `profile` as a REQUIRED string: the caller (the app-side profile picker, or the
// human in chat) names which Hermes profile this call is for, and this module resolves that
// profile's relay endpoint + token freshly from disk. There is no default profile and no profile
// allow-list — a name that is not configured fails with the exact path that needs creating.
//
// The surface is read/propose only. `smartssh_dispatch` exists for the case where the human has
// already answered the app's own approval (Enter in the app / the confirmation code); the app is
// still the only component that runs anything, and the relay only records.
import { readProfile, describe as describeProfile, requireProfileName } from './profiles.mjs'
import { createRelayClient, RelayError, CONTEXT_TEXT_UNAVAILABLE } from './relayClient.mjs'

const PROFILE_SCHEMA = {
  type: 'string',
  description: 'Hermes profile this call is for (required; no default). The app picks it; it decides ' +
    'which relay endpoint and token are used, so two profiles never share one.',
}

function tool (name, description, properties, required) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: { profile: PROFILE_SCHEMA, ...properties }, required: ['profile', ...required], additionalProperties: false },
  }
}

export const TOOLS = Object.freeze([
  tool('smartssh_list_tabs',
    'List the SSH tabs the SmartSSH app has registered with this profile\'s relay (tab_id, session_id, ' +
    'host, first/last seen, prompt trust). This is the only place a tab_id comes from.',
    {}, []),
  tool('smartssh_get_context',
    'Read the relay\'s stored context metadata for one tab (line_count, truncated_lines, ' +
    'redacted_segments, severity, range, at). The relay keeps counters only and never the terminal ' +
    'text, so this returns terminal_text: null with the reason — never treat counters as content.',
    { tab_id: { type: 'string', description: 'tab_id from smartssh_list_tabs' } }, ['tab_id']),
  tool('smartssh_request_context',
    'Ask the app to push a fresh context window for one tab on its next poll. The push updates the ' +
    'metadata only; the terminal text still never leaves the app.',
    {
      tab_id: { type: 'string', description: 'tab_id from smartssh_list_tabs' },
      session_id: { type: 'string', description: 'optional; defaults to the session the relay registered for the tab' },
    }, ['tab_id']),
  tool('smartssh_create_proposal',
    'Propose a command for one tab. The app shows it to the human and runs it only after approval; ' +
    'the relay executes nothing. risk is mandatory: read = read-only, write = needs Enter in the app, ' +
    'danger = needs the four-digit code. Proposals expire after 120 s.',
    {
      tab_id: { type: 'string', description: 'tab_id from smartssh_list_tabs' },
      command: { type: 'string', description: 'the exact command line the app should run (max 4096 chars)' },
      risk: { type: 'string', enum: ['read', 'write', 'danger'], description: 'mandatory safety tier; there is no default' },
      why: { type: 'string', description: 'optional short reason shown to the user (max 280 chars)' },
      session_id: { type: 'string', description: 'optional; defaults to the session the relay registered for the tab' },
      ttl_seconds: { type: 'number', description: 'optional; the relay always expires after 120 s, so anything else returns a warning' },
    }, ['tab_id', 'command', 'risk']),
  tool('smartssh_get_proposal',
    'Read a proposal\'s state (proposed / executing / rejected), rejection reason and attempts left. ' +
    'An expired or already-dispatched proposal answers 410 and is reported as proposal_expired.',
    { proposal_id: { type: 'string' } }, ['proposal_id']),
  tool('smartssh_reject_proposal',
    'Reject a proposal with a reason the user will see. Rejection is stored by the relay and the ' +
    'proposal can never be dispatched afterwards.',
    { proposal_id: { type: 'string' }, reason: { type: 'string', description: 'non-empty reason, shown to the user' } },
    ['proposal_id', 'reason']),
  tool('smartssh_dispatch',
    'Dispatch an already-approved proposal. command_id doubles as the Idempotency-Key, so the same ' +
    'approval retried never executes twice; a danger proposal needs the four-digit confirm code.',
    {
      proposal_id: { type: 'string' },
      command_id: { type: 'string', description: 'Idempotency-Key; reuse it on a retry, never invent a new one' },
      tab_id: { type: 'string' },
      session_id: { type: 'string' },
      confirm: { type: 'string', description: 'required for risk=danger: the 4-digit code the relay put in the proposal' },
    }, ['proposal_id', 'command_id', 'tab_id', 'session_id']),
])

export const TOOL_NAMES = Object.freeze(TOOLS.map(entry => entry.name))

/**
 * Resolve a profile into a ready client. Fresh from disk every call (no cross-profile cache).
 */
export function clientFor (profile, { env = process.env, fetchImpl } = {}) {
  const resolved = readProfile({ profile, env })
  const client = createRelayClient({
    relayUrl: resolved.relayUrl,
    token: resolved.token,
    profile: resolved.profile,
    fetchImpl,
  })
  return { client, identity: describeProfile(resolved) }
}

/** Argument shape guard: an array/string here means the caller (or a model) sent nonsense. */
function asArgs (args) {
  if (args === undefined || args === null) return {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new RelayError('bad_arguments', 'tool arguments must be a JSON object.')
  }
  return args
}

/**
 * Run one tool. Returns a plain JSON-able object; throws RelayConfigError / RelayError with a
 * readable `code` + `message`, which the MCP layer turns into `isError: true` content.
 */
export async function callTool (name, rawArgs, { env = process.env, fetchImpl } = {}) {
  const args = asArgs(rawArgs)
  const spec = TOOLS.find(entry => entry.name === name)
  if (!spec) {
    throw new RelayError('unknown_tool',
      `unknown tool ${JSON.stringify(name)}; available tools: ${TOOL_NAMES.join(', ')}.`)
  }
  if (typeof args.profile !== 'string' || args.profile.trim().length === 0) {
    // Same sentence the profile resolver produces, so the model sees one wording everywhere.
    requireProfileName(args.profile)
  }
  const { client, identity } = clientFor(args.profile, { env, fetchImpl })
  const withIdentity = payload => ({ ok: true, profile: identity.profile, relay_url: identity.relay_url, ...payload })

  switch (name) {
    case 'smartssh_list_tabs': {
      const result = await client.listTabs()
      return withIdentity({
        count: result.count,
        tabs: result.tabs,
        ...(result.count === 0
          ? { note: 'no tabs registered: the app registers a tab only while SmartSSH is running with this ' +
              'profile\'s relay URL and token, and the relay forgets tabs when it restarts.' }
          : {}),
      })
    }
    case 'smartssh_get_context': {
      const context = await client.getContext(args.tab_id)
      return withIdentity({
        tab_id: context.tab_id ?? args.tab_id,
        session_id: context.session_id ?? null,
        line_count: context.line_count ?? null,
        truncated_lines: context.truncated_lines ?? null,
        redacted_segments: context.redacted_segments ?? null,
        severity: context.severity ?? null,
        range: context.range ?? null,
        at: context.at ?? null,
        terminal_text: null,
        terminal_text_unavailable: CONTEXT_TEXT_UNAVAILABLE,
      })
    }
    case 'smartssh_request_context': {
      const result = await client.requestContext({ tabId: args.tab_id, sessionId: args.session_id })
      return withIdentity({ request_id: result.request_id, expires_at: result.expires_at, note: result.note })
    }
    case 'smartssh_create_proposal': {
      const result = await client.createProposal({
        tabId: args.tab_id,
        command: args.command,
        risk: args.risk,
        why: args.why,
        sessionId: args.session_id,
        ttlSeconds: args.ttl_seconds,
      })
      return withIdentity({
        proposal_id: result.proposal_id,
        risk: result.risk,
        expires_at: result.expires_at,
        session_id: result.session_id,
        ...(result.confirm_expected === undefined ? {} : { confirm_expected: result.confirm_expected }),
        ...(result.warnings ? { warnings: result.warnings } : {}),
        note: 'the app shows this proposal to the human; the relay stores it and executes nothing. ' +
          'Nothing runs until the human approves in the app.',
      })
    }
    case 'smartssh_get_proposal': {
      const result = await client.getProposal(args.proposal_id)
      return withIdentity({ ...result })
    }
    case 'smartssh_reject_proposal': {
      const result = await client.reject(args.proposal_id, args.reason)
      return withIdentity({ ...result })
    }
    case 'smartssh_dispatch': {
      const result = await client.dispatch({
        proposalId: args.proposal_id,
        commandId: args.command_id,
        tabId: args.tab_id,
        sessionId: args.session_id,
        confirm: args.confirm,
      })
      return withIdentity({ ...result })
    }
    default:
      throw new RelayError('unknown_tool', `unknown tool ${JSON.stringify(name)}.`)
  }
}

/** One readable line for any failure this module can throw. Never contains a token. */
export function readableError (error) {
  const code = typeof error?.code === 'string' ? error.code : 'internal_error'
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message
    : 'the SmartSSH relay tool failed without a message; check the relay and the profile config.'
  return { code, message, ...(error?.attempts_left === undefined ? {} : { attempts_left: error.attempts_left }) }
}
