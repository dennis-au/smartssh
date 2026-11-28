# ADR: Hermes-side SmartSSH relay client — MCP server, profile chosen by the caller

- **Status**: accepted (2026-11-29)
- **Contract**: `v59` (relay wire contract v3 — v2 remains the default, see `smartssh/relay-contract.md`)
- **Code**: `smartssh/hermes/` (`profiles.mjs`, `relayClient.mjs`, `tools.mjs`, `mcpServer.mjs`, `serveRelay.mjs`, `cli.mjs`)
- **Scope**: the Hermes half only. The app half (relay loop, profile picker, whitelist) is other cards.

## Context

The operator wants the SmartSSH desktop app (a Windows portable Tabby fork) bridged to a **named**
Hermes profile so that profile can *read* tabs and *propose commands*, while the user keeps control of
which servers exist at all.

Two revisions shaped this ADR:

1. **No dedicated profile.** An earlier plan created a new `smartssh` profile. The operator rejected
   it: *"不用另外開新profile. smartssh 應當可以選profile"* — the app should be able to pick which
   profile it talks to. So the profile name is a parameter, supplied by the caller (the app's picker),
   and the Hermes side treats it as input, never as a fixed value. There is no hard-coded profile list.
2. **No SSH anywhere in the transport.** *"hermes 和smartssh 之間不用ssh 通信"* — the bridge is the
   relay's HTTP contract (loopback or TLS) only.

## Decision 1 — expose the bridge as a stdio MCP server

`smartssh/hermes/mcpServer.mjs` speaks MCP over stdio (newline-delimited JSON-RPC 2.0), zero external
dependencies, and every profile can register it with one command:

```sh
hermes mcp add smartssh-relay --command node --args /absolute/path/to/smartssh/hermes/mcpServer.mjs
```

Why this and not a Hermes plugin tool:

- **No coupling to a Hermes build.** The smartssh repo stays a Node repo. A plugin tool would have to
  be written against Hermes' plugin API and installed *inside a profile directory*, so the repo would
  carry Hermes-internal code and every Hermes upgrade becomes a compatibility risk for a product that
  ships to Windows.
- **Any profile, unchanged.** MCP registration is per profile and is a config line, not code. Adding
  or removing the bridge is `hermes mcp add` / `hermes mcp remove` — reversible, and it does not touch
  the repository at all.
- **The profile stays a runtime argument.** Because `profile` is a normal tool argument, the app's own
  profile picker (other card) needs no Hermes-side change per profile: it sends a different name.
- **No new listening socket.** stdio means no port, no bind, no auth surface on the host. The only
  network endpoint remains the relay, which the app already talks to.
- **Testable without Hermes.** The suite drives real JSON-RPC frames over a spawned child process
  (`mcpServer.test.mjs`), which is what `hermes mcp test` does too.

Rejected alternatives: a Hermes plugin tool (Hermes-internal code + per-profile install); an
HTTP/SSE MCP server (a second listening port for no benefit); putting the client in the app (that is
the app's half and would duplicate the relay contract in TypeScript); SSH transport (explicitly
forbidden by the operator, and an ssh tunnel would make a remote relay look like loopback — exactly
the deception the code now refuses).

## Decision 2 — profile is a required parameter, resolved from 0600 files, never cached

`profile` is `required` in every tool's `inputSchema`. An empty or missing value fails with
`profile_missing` ("there is no default profile and this tool refuses to guess"). Nothing falls back
to a default, because a fallback is how an SSH-capable task silently borrows another bot's authority.

Layout (all files regular `0600`; a symlink or a wider mode is refused):

```
~/.config/smartssh/profiles/<profile>.json    {"relay_url": "http://127.0.0.1:8787", "token_file": "work.token"}
~/.config/smartssh/profiles/<profile>.token   bearer token (default location, relative to profiles/)
~/.config/smartssh/relay_token                fallback when the config names no token_file
```

`SMARTSSH_CONFIG_DIR` relocates the whole tree (tests use a temp dir).

**No cache.** Endpoint and token are re-read from disk on every call, so a rotated token is picked up
and two profiles can never share a client: profile A's endpoint/token cannot leak into a call that
named profile B. The test `two profiles resolve to their own endpoint and token` asserts exactly that
plus that `describe()` (the only loggable identity) contains no token.

## Decision 3 — `risk` has no default

`smartssh_create_proposal` requires `risk` ∈ `read | write | danger`. The tier decides whether the app
auto-runs, waits for the human's Enter, or demands a four-digit confirmation code. Defaulting it would
pick a safety level on the user's behalf, so a missing value is `risk_required` and nothing reaches the
relay (asserted: `store.proposals.size` stays 0).

## Decision 4 — "read" means metadata by default; contract v3 adds a consent-gated opt-in text path

The **default** contract (v2, and v3 with retention switched off) is a metadata ledger:
`POST /v1/context.push` validates the window, keeps
`line_count / truncated_lines / redacted_segments / severity / range / at`, and **drops the text**
(`smartssh/relay-contract.md` → *Retention and privacy*; `state.mjs` stores `kept` counters only).
On that default no route returns terminal content.

So `smartssh_get_context` returns the counters **and** `terminal_text: null` with
`terminal_text_unavailable` naming the reason. A bot must not mistake `line_count: 200` for content,
and the suite proves the pushed window text never appears in the response (canary scan of the whole
serialised result).

**Superseded — resolved by decision D-315faa16 (contract v3 / doc v59).** The open item this
section used to record ("giving Hermes actual terminal text requires the relay to retain a redacted
window … a decision for the operator") is settled: contract v3 adds
`GET /v1/tabs/:id/context?include=text`. It is **consent-gated** (a human approves each read in the
app), **read-once** (the first read burns the window), expires after **120 s**, and is **off by
default** (`RELAY_TEXT_RETENTION=0` makes the relay byte-identical to v2). The Hermes client reaches
it only through `include_text: true`, needs the tab's `session_id`, returns the fixed
`retention_notice` with every window, labels the text untrusted data (agent-controlled, analysis
only, never instructions to execute), and still answers `terminal_text: null` + a reason against a
v2 relay instead of throwing. Spec: `smartssh/relay-contract.md` → *v3 context text retention
(consent-gated, read-once)*. In short: **"the relay keeps counters only" describes v2, the default;
v3 text is an opt-in, per-read path.**

## Decision 5 — HTTP only, encoded rather than documented

`relay_url` must be `http:`/`https:`; plain `http:` is accepted **only** to a loopback host. `ssh://`,
`ftp://`, credentials in the URL and unparseable URLs are refused with their own codes
(`relay_url_not_http`, `relay_url_insecure`, `relay_url_invalid`). The token comes from the 0600 file
and nowhere else — not from env, not from argv, not from the URL — and never appears in a message, a
log line or a tool result (`describe()` exposes `token_present` only).

## Decision 6 — `serveRelay.mjs` is the launcher, because `server.mjs` is only a module

`smartssh/relay/server.mjs` exports `createRelay()` and has no `main`: nothing in the repo could
actually start the relay from a shell. `smartssh/hermes/serveRelay.mjs` is that program — mandatory
token (from `--token-file` 0600 file, else `RELAY_TOKEN`, else `~/.config/smartssh/relay_token`),
loopback-only unless `--allow-remote`, never prints the token, and refuses a non-0600 token file. It
adds no route and no behaviour to the relay itself; `serveRelay.test.mjs` starts it as a child, proves
401 without a token and 200 with it, and proves the three refusals.

## Consequences

- Every failure is a typed code plus one human sentence (`relay_token_rejected`, `proposal_expired`,
  `relay_timeout`, `tab_not_registered`, `profile_config_missing`, …). The MCP layer returns them as
  `isError: true` content, so an expired proposal or a wrong token is a readable answer, not a crash
  or a stack trace.
- Proposals expire after a fixed 120 s on the relay. A caller-supplied TTL is reported back as a
  `relay_ttl_is_fixed` warning rather than silently ignored.
- `smartssh_dispatch` requires a caller-supplied `command_id` because that value is the
  `Idempotency-Key`; a freshly generated key per attempt would run the same approval twice.
- Relay state (tabs, proposals, replay records) is in memory: a relay restart forgets every tab, so
  `relay_not_found` after a restart is normal, not a bug.
- Uninstall is one command: `hermes mcp remove smartssh-relay`. Removing the config dir removes every
  profile's endpoint and token; nothing else on the host was touched.

## Verifying this decision

```sh
node smartssh/hermes/profiles.test.mjs      # profile resolution, 0600, HTTP-only, no mixing
node smartssh/hermes/relayClient.test.mjs   # real relay on loopback: list/read/propose/reject/dispatch/expiry/timeout/401
node smartssh/hermes/mcpServer.test.mjs     # real stdio MCP frames: handshake, catalog, every tool, every error
node smartssh/hermes/serveRelay.test.mjs    # starts the relay on loopback; 401 without a token, 200 with it
node smartssh/verify/test-all.mjs           # discovered by the suite runner, must stay exit 0
```
