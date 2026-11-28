# `smartssh/hermes/` — Hermes side of the SmartSSH relay bridge

The Hermes half of the bridge: a zero-dependency HTTP client for relay v2 (`smartssh/relay/`), wrapped
as an MCP stdio server plus a CLI. The profile is a **required parameter on every call** — the caller
(the app's picker) names which Hermes profile the call is for, and that name selects the relay endpoint
and token. There is no default profile and no built-in list.

Design rationale, including why MCP rather than a Hermes plugin tool, and what "read" can and cannot
mean on contract v2: [`smartssh/docs/adr-hermes-relay-client.md`](../docs/adr-hermes-relay-client.md).

## What the bot can do

| Tool | What it does |
| --- | --- |
| `smartssh_list_tabs` | tabs the app registered with the relay (`tab_id`, `session_id`, `host`, first/last seen, prompt trust) |
| `smartssh_get_context` | stored context **metadata** for a tab — `line_count`, `truncated_lines`, `redacted_segments`, `severity`, `range`, `at`; `terminal_text` is `null` because relay v2 never keeps the text |
| `smartssh_request_context` | ask the app to push a fresh window on its next 1 s poll (updates metadata only) |
| `smartssh_create_proposal` | propose a command for a tab; the app shows it to the user and is the only thing that runs it. `risk` (`read`/`write`/`danger`) is mandatory |
| `smartssh_get_proposal` | `proposed` / `executing` / `rejected`, rejection reason, attempts left |
| `smartssh_reject_proposal` | reject with a reason the user sees; the proposal can never be dispatched afterwards |
| `smartssh_dispatch` | dispatch an already-approved proposal; `command_id` doubles as the `Idempotency-Key`, and `danger` needs the relay's four-digit code |

Every tool returns `{ ok, profile, relay_url, … }` or an error code with one human sentence. Nothing
in this directory can execute a shell: the relay records, the app runs.

## Setup

```sh
# 1. one directory per profile (0600, regular files — symlinks and wider modes are refused)
mkdir -p ~/.config/smartssh/profiles
chmod 700 ~/.config/smartssh ~/.config/smartssh/profiles

cat > ~/.config/smartssh/profiles/project-manager.json <<'JSON'
{"relay_url": "http://127.0.0.1:8787", "token_file": "project-manager.token"}
JSON

# 2. the relay token — the same value the relay is started with (RELAY_TOKEN)
printf '%s' "$RELAY_TOKEN" > ~/.config/smartssh/profiles/project-manager.token
chmod 600 ~/.config/smartssh/profiles/project-manager.json ~/.config/smartssh/profiles/project-manager.token

# 3. the relay itself (loopback; the app and Hermes both point at it)
node smartssh/hermes/serveRelay.mjs --port 8787 --token-file ~/.config/smartssh/profiles/project-manager.token

# 4. register the MCP server with the profile that should be able to use it
hermes mcp add smartssh-relay --command node --args /absolute/path/to/smartssh/hermes/mcpServer.mjs
hermes mcp test smartssh-relay
```

`token_file` is optional; when it is missing the token is read from `~/.config/smartssh/relay_token`
(the original single-token location). A second profile with its own `relay_url` and token file is fully
isolated — resolution happens from disk on every call, so nothing is shared or cached.

Transport is HTTP only: `relay_url` must be `http://` to a loopback host, or `https://` anywhere.
`ssh://` URLs are refused (`relay_url_not_http`), which is the code-level half of "Hermes and SmartSSH
never talk over SSH".

## From a shell

```sh
node smartssh/hermes/cli.mjs list-tools
node smartssh/hermes/cli.mjs list_tabs --profile project-manager
node smartssh/hermes/cli.mjs get_context --profile project-manager --tab_id <tab_id>
node smartssh/hermes/cli.mjs create_proposal --profile project-manager \
  --tab_id <tab_id> --risk read --command 'uptime' --why 'check load'
node smartssh/hermes/cli.mjs get_proposal --profile project-manager --proposal_id <id>
node smartssh/hermes/cli.mjs reject_proposal --profile project-manager --proposal_id <id> --reason 'not now'
```

Exit `0` on success, `1` on a typed failure (prints `{"code","message"}`), `2` on a usage error. The
token is never printed, passed on the command line, or written anywhere.

## Behaviour worth knowing

- **Proposals expire after 120 s** (fixed by the relay). `ttl_seconds` is accepted but anything other
  than 120 returns a `relay_ttl_is_fixed` warning.
- **Relay state is in memory.** Tabs, proposals and replay records vanish when the relay restarts;
  `relay_not_found` right after a restart is expected.
- **Reading is metadata only.** `terminal_text` is always `null` on contract v2 — see the ADR's
  "open item" for what a text-retaining contract v3 would require.
- **Failures are typed, never thrown at the user raw**: `profile_missing`, `profile_invalid`,
  `profile_config_missing`, `profile_config_permissions`, `token_missing`, `token_permissions`,
  `relay_url_not_http`, `relay_url_insecure`, `relay_token_rejected`, `relay_not_found`,
  `relay_timeout`, `relay_unreachable`, `tab_not_registered`, `risk_required`, `command_too_long`,
  `proposal_expired`, `stale_approval`, `confirm_mismatch`, `unknown_tool`.

## Tests

```sh
node smartssh/hermes/profiles.test.mjs
node smartssh/hermes/relayClient.test.mjs
node smartssh/hermes/mcpServer.test.mjs
node smartssh/hermes/serveRelay.test.mjs
node smartssh/verify/test-all.mjs   # picks all four up; must stay exit 0
```

The client suite runs against the **real** `createRelay()` on `127.0.0.1:0` (never a mock of the
contract), and the MCP suite drives real JSON-RPC frames through a spawned `mcpServer.mjs`.
