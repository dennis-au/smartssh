# SmartSSH relay wire contract

Version: SmartSSH 1.0.238 (contract v3, doc v59) · Scope: `smartssh/relay/`

This document is derived from the implemented behavior of `smartssh/relay/server.mjs`,
`smartssh/relay/state.mjs`, `smartssh/relay/response.mjs` and the assertions in
`smartssh/relay/relay.test.mjs` (37 tests, all passing), plus a direct probe of the
running server. Every statement below is something the relay was observed to do. Where a
behavior is *not* enforced, this document says so explicitly — see
[Non-requirements](#non-requirements-things-the-relay-does-not-enforce).

`createRelay({ store })` returns an unbound Node `http` server. It records dispatches for a
desktop client; **it never executes a shell command**. All state is in process memory
(`createStore()`), so state, proposals and replay records vanish on restart.

## Transport and authentication

- HTTP/1.1 over a single origin. Run it on loopback or behind TLS; the relay itself
  terminates no TLS.
- Every response is `Content-Type: application/json` and `Cache-Control: no-store`.
- **Every route requires** `Authorization: Bearer <RELAY_TOKEN>`. The header is compared
  with `crypto.timingSafeEqual` against `Bearer ` + `process.env.RELAY_TOKEN`, read once when
  `createRelay()` is called.
  - Any mismatch, missing header, or *unset* `RELAY_TOKEN` (which makes every request
    invalid) → `401` with `{"error":"token_invalid"}`.
  - Auth is checked **before** the body is read or parsed: a malformed JSON body with a bad
    token returns `401 token_invalid`, and the same body with a good token returns
    `400 bad_request`.
- The query string is stripped before routing (`req.url.split('?')`); path segments are
  matched verbatim and are **not** percent-decoded.

## Routes

| Method | Path | Success | Errors |
| --- | --- | --- | --- |
| POST | `/v1/context.request` | `200` `{request_id, expires_at, want_text}` (+ `tab_id, retargeted_from, hint` when retargeted) | `400 bad_request`, `404 tab_offline` |
| GET | `/v1/profiles` | `200` `{profiles: [<name>, …]}` — names only, sorted | — (an unreadable profiles dir answers `200` with `{"profiles":[]}`) |
| POST | `/v1/context.push` | `200` push result (`+ retained` on a retention push) | `400 bad_request`, `400 retention_requires_default_rules`, `409 retain_not_requested`, `413 truncation_refused` |
| GET | `/v1/tabs/:tab_id/context` | `200` stored metadata (`+ text_state`) | `404 not_found` (tab never pushed) |
| GET | `/v1/tabs/:tab_id/context?include=text` | `200` metadata + `terminal_text`, then wiped | `404 not_found`, `409 context_text_declined`, `410 context_text_burned`, `410 context_text_expired` |
| POST | `/v1/proposal` | `200` proposal (+ `tab_id, session_id, retargeted_from, hint` when retargeted) | `400 bad_request`, `404 tab_offline`, `503 internal_error` (code space exhausted) |
| GET | `/v1/proposal/:proposal_id` | `200` proposal state | `410 proposal_dead` |
| POST | `/v1/proposal/:proposal_id/reject` | `200` rejected | `400 bad_request`, `410 proposal_dead`, `410 proposal_done` |
| POST | `/v1/command.dispatch` | `200` executing | `400 missing_idempotency_key`, `400 bad_request`, `409 stale_approval`, `410 proposal_dead`, `422 confirm_mismatch` |
| POST | `/__fault` | `200 {"armed":true}` — **dev only** | `400 bad_request`; `404 not_found` unless `RELAY_DEV=1` |

Any other path or method falls through to `404 {"error":"not_found"}` — including `PUT` /
`DELETE` on a real route, and `/__reset` (which does not exist in any mode).

A `POST` whose body is absent, invalid JSON, or valid JSON that is not a plain object
(array, `null`, scalar) gets `400 bad_request`.

### Error envelope

All errors share one shape, with a stable machine `error` code and a human `message` from
`response.mjs`:

```json
{"error": "stale_approval", "message": "Approval is no longer valid for this dispatch."}
```

| Status | `error` | Extra fields |
| --- | --- | --- |
| 400 | `bad_request` | — |
| 400 | `missing_idempotency_key` | — |
| 400 | `retention_requires_default_rules` | — |
| 401 | `token_invalid` | — |
| 404 | `not_found` | — |
| 404 | `tab_offline` | `tab_id`, `online_tabs`, `hint` (see *Tab liveness*) |
| 409 | `stale_approval` | — |
| 409 | `retain_not_requested` | — |
| 409 | `context_text_declined` | — |
| 410 | `proposal_dead` | `attempts_left: 0` |
| 410 | `proposal_done` | — |
| 410 | `context_text_burned` | — |
| 410 | `context_text_expired` | — |
| 413 | `truncation_refused` | — |
| 422 | `confirm_mismatch` | `attempts_left` |
| 500 / 503 | `internal_error` | — |

## `GET /v1/profiles` (additive) — the app's Hermes profile picker

The SmartSSH app lets the operator choose **which existing Hermes profile** it talks to. There is no
profile created for the app and no default profile anywhere in the chain; the app has to be told a
name. This route is how it is told what the choices are.

```
GET /v1/profiles
Authorization: Bearer <token>
→ 200 {"profiles": ["code-guy", "product-tester", "project-manager"]}
```

- **Names only.** No path, no per-profile metadata, no token, no file content. The response is safe to
  display and safe to commit in a screenshot; it carries nothing that is not already a directory name.
- The list is the **directories** under the Hermes profiles root — `$SMARTSSH_HERMES_PROFILES_DIR`,
  else `~/.hermes/profiles` — filtered to names matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and
  sorted. Nothing is invented: if the directory does not exist or cannot be read, the answer is
  `200 {"profiles": []}` and the app says the relay reports 0 profiles.
- Behind the normal bearer check, so a wrong or missing token is the usual `401 token_invalid`. The
  picker necessarily has the token *before* it has a profile; that is the order the two are entered in.
- Additive: it changes no existing body and no existing route, so a v2/v3 client is unaffected.
  `smartssh/verify/profile-select.test.mjs` drives the route on a live server and
  `smartssh/relay/profiles.test.mjs` pins the wire shape.

## `POST /v1/context.push`

Pushes a window of terminal output **for redaction scoring and truncation counting only**.

Request body:

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `tab_id` | string | yes | non-empty after trim |
| `session_id` | string | yes | non-empty after trim |
| `text` | string | yes | the window to validate; UTF-8 bytes ≤ 262144 |
| `line_count` | integer | yes | **must equal** `text.split('\n').length` |
| `truncated_lines` | integer | yes | client-side drops, `>= 0` |
| `redacted_segments` | integer | yes | **must equal** `masks.length` |
| `masks` | array | yes | validated for length only; contents are never stored |
| `severity` | string | yes | one of `none`, `suspicious`, `deception` |
| `range.fromLine` | integer | yes | `>= 1` |
| `range.toLine` | integer | yes | `toLine - fromLine + 1 === line_count` |
| `range.at` | string \| integer | no | defaults to the server's ISO-8601 timestamp |

Extra fields such as `host`, `cwd`, `exit_code` or `invisible_escalation` are accepted but
**ignored**: they are not stored and never appear in a response. Client-supplied `warnings`
are ignored too.

Validation is all-or-nothing: any of the checks above failing returns a single
`400 bad_request` with no field detail. The only distinct validation code is the byte cap:
`text` over **262144 bytes** of UTF-8 returns `413 truncation_refused` (exactly 262144 bytes
is accepted).

### Server-side truncation

The relay keeps only the **last 200 lines** of a window
(`MAX_LINES = 200`). Let

```
server_dropped_lines = max(0, line_count - 200)
```

The response reports both counters, and they are different numbers on purpose:

- `received.line_count` = `line_count - server_dropped_lines` (lines actually retained)
- `received.truncated_lines` = **client `truncated_lines` + `server_dropped_lines`** — the
  cumulative drop count across both ends
- `received.server_dropped_lines` = the server's own share only
- `received.range` = `{fromLine: fromLine + server_dropped_lines, toLine}`, so the kept range
  still brackets exactly `received.line_count` lines

Response `200`:

```json
{
  "session_id": "s1",
  "received": {
    "line_count": 200,
    "truncated_lines": 150,
    "redacted_segments": 0,
    "severity": "none",
    "range": {"fromLine": 151, "toLine": 350},
    "server_dropped_lines": 50
  },
  "warnings": []
}
```

`warnings` is **server-generated only**; the client cannot add any:

| Warning | When |
| --- | --- |
| `{"code":"server_truncated","dropped_lines":n}` | the server dropped `n > 0` lines |
| `{"code":"severity_recorded"}` | `severity !== "none"` (recorded, not acted on) |

### `GET /v1/tabs/:tab_id/context`

Returns the stored metadata for the last push on that tab, flattened (no `received` wrapper):

```json
{"tab_id":"t1","session_id":"s1","line_count":200,"truncated_lines":150,
 "redacted_segments":0,"severity":"none","range":{"fromLine":151,"toLine":350},
 "at":"2026-11-26T14:21:00Z"}
```

Unknown tab → `404 not_found`. This endpoint — like the push response — contains no
terminal text and no mask contents; the test suite asserts a canary string pushed in `text`
never appears in the serialized response. Contract v3 adds one field, `text_state`
(`none` | `available` | `burned` | `expired` | `declined`), which says whether a retained
window exists without revealing anything it holds.

## v3 context text retention (consent-gated, read-once)

Contract v3 lets the relay keep the **last window of already-redacted terminal output** so a
reader can see what a tab is doing. It is off unless a human consents to that particular read,
and a retained window leaves the relay exactly once.

### The retention promise

| Property | Value |
| --- | --- |
| Consent | a `POST /v1/context.request` with `want_text: true`, then a `POST /v1/context.push` naming that `request_id`. One request authorises exactly one push. |
| Read-once | the first `GET …/context?include=text` returns the text and immediately wipes it (`text_state: "burned"`); a second read is `410 context_text_burned`. |
| Lifetime | **120 s** from the moment the text was stored (the same `TTL_MS` as proposals), enforced lazily on read. Past it the text is wiped and reads answer `410 context_text_expired`. |
| Size | the last **200 lines** (`MAX_LINES`) and at most **32768 UTF-8 bytes**, cut on line boundaries. A single line larger than the whole budget keeps its tail, cut on a UTF-8 character boundary. `retained.text_truncated_lines` reports how many whole lines were dropped. |
| Redaction | three passes: the app redacts the window, the app's relay client fails closed, and **the relay re-runs `smartssh/core/redact.mjs` itself**. A throw, or *any* mask found by the relay's own pass, stores nothing: `retained: {text: false, reason: "redaction_failed"}` with `200` — the push still succeeds. |
| Single egress | text exists in exactly one response: `GET /v1/tabs/:tab_id/context?include=text`. The push response, the counters GET, the inbox, the proposal routes, every error body and every log never carry it. |
| Storage | process memory only, in one `contextText` map keyed by `tab_id`. No state file, no ring buffer, no crash dump, no persistence. |
| Kill switch | with `RELAY_TEXT_RETENTION=0` (read once, when the store is created) the relay is byte-identical to contract v2: `want_text`, `text_state` and `retained` are absent from every response, `include=text` is ignored, and a retention push is refused with `409 retain_not_requested` rather than silently downgraded. |
| Audit | `{tab_id, request_id, bytes, masks, outcome, at}` — no text and no mask contents. It is process memory only and no route returns it. |

A later push for the same tab deletes the retained window: the consent described the window that
was pushed, not the next one.

### `POST /v1/context.request`

Asks a registered tab to push a fresh window on its next inbox poll.

```json
{"tab_id": "<tab_id from POST /v1/tabs>", "want_text": false}
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `tab_id` | string | yes | the tab to ask; the same id the inbox and the push use, non-empty after trim |
| `session_id` | string | no | recorded when the caller knows it; it is not used to identify the request |
| `want_text` | boolean | no | default `false`; `true` means the human in the app must allow this one read |

A body that carries no `tab_id` — `{}`, `{session_id}`, or an alias such as `{tab}` — is
`400 bad_request`, because the request cannot name a tab.

Optional `want_text` (boolean, default `false`). The pending request remembers it, keeps the 120 s
`TTL_MS`, and the response gains `want_text`. The app's inbox item gains `want_text: true` **only
when the request asked for text** — a counters-only request keeps the contract v2 item shape,
where absence means `false`. With the flag the app knows it must ask a human before it may push
text: allow → `retain_text: true` + `request_id`; refuse → `declined: true` + `request_id`.

### Consent fields on `POST /v1/context.push`

| Field | Type | Default | Rule |
| --- | --- | --- | --- |
| `retain_text` | boolean | false | `true` requires a live `request_id`, otherwise `409 retain_not_requested` |
| `request_id` | string | — | required with `retain_text: true`; must be unexpired, `want_text: true`, unconsumed, and for the same `tab_id` |
| `declined` | boolean | false | consumes the request, records `text_declined`, stores no text |
| `enabledRules` | — | — | `retain_text: true` together with this field is `400 retention_requires_default_rules` (retention is never narrowed) |

The response gains, on a retention path only:

```json
"retained": {"text": true, "text_truncated_lines": 0}
"retained": {"text": false, "reason": "redaction_failed"}
"retained": {"text": false, "reason": "declined"}
```

**The push response never echoes text.** A refused retention push (`409`) changes nothing: no
counters are recorded and the consent is not spent.

### `GET /v1/tabs/:tab_id/context?include=text`

The only route that may return text. It requires `session_id` to match the stored entry and sends
`Cache-Control: no-store`.

| State | Response |
| --- | --- |
| available | `200 {…counters, terminal_text, text_state: "delivered", burned_at}` — wiped before the response is written |
| already read | `410 context_text_burned` |
| past 120 s | `410 context_text_expired` |
| the human declined | `409 context_text_declined` |
| no consent, wrong `session_id`, unknown tab | `404 not_found` — one identical body, so a caller cannot probe which tab holds text |

Never: raw text, mask contents / `srcSpan` / matched token, text in a log, text in an error or
warning body, text in a push response, text in the counters GET, text in the inbox, text on disk.

## Proposals

### `POST /v1/proposal`

Request: `{tab_id, session_id, risk, command}`.

- `tab_id`, `session_id`, `command` must be non-empty strings; `command.length` ≤ **4096
  characters** (not bytes); `risk` must be `read`, `write` or `danger`. Anything else →
  `400 bad_request`.
- Client-supplied `confirm_expected`, `attempts` or `expires_at` are ignored.

Response `200`:

```json
{"proposal_id":"<uuid-v4>","risk":"danger","confirm_expected":"0417","expires_at":1795738280000}
```

- `confirm_expected` is present **only** for `risk: "danger"` and always matches `^\d{4}$`.
  The four-digit code is drawn from `0..9999` **without replacement for the store's
  lifetime**; a code is never released when its proposal expires, retries, or is rejected.
  When all 10 000 codes are consumed, creation returns `503 internal_error`.
- Proposals expire **120 seconds** after creation: `expires_at = now() + 120000` (epoch
  milliseconds). A proposal is usable while `now <= expires_at`; one millisecond later it is
  dead.
- `attempts_left` starts at **3** and is consumed only by wrong danger confirmations.

### `GET /v1/proposal/:proposal_id`

```json
{"proposal_id":"…","status":"proposed","rejection_reason":null,
 "attempts_left":3,"expires_at":1795738280000}
```

`status` is `proposed`, `executing` or `rejected`; `rejected_at` is added when rejected.

**Unknown, expired, and out-of-attempts proposals all return `410 proposal_dead`
(`attempts_left: 0`) — not `404`.** Clients cannot distinguish "never existed" from
"expired" from "burned", and should not try.

### `POST /v1/proposal/:proposal_id/reject`

Request: `{reason, ts?}` — `reason` a non-empty string, `ts` an optional integer.

- Dead proposal → `410 proposal_dead`.
- Already `executing` or `done` → `410 proposal_done`.
- Already `rejected` → `200` and **idempotent**: the first `reason`/`rejected_at` win; later
  rejections neither overwrite them nor consume attempts.
- `200`: `{proposal_id, status:"rejected", reason, rejected_at, attempts_left}`.
- Rejection does **not** consume a confirmation attempt and does **not** release the code.
  After a rejection the proposal can never be dispatched (`409 stale_approval`).

## `POST /v1/command.dispatch`

Request headers: `Idempotency-Key: <key>` — **required**, non-empty.
Request body: `{proposal_id, command_id, tab_id, session_id, confirm?}`.

Server-side evaluation order (each step returns immediately):

1. `Idempotency-Key` missing/empty → `400 missing_idempotency_key`. A body field
   `idempotency_key` is never used as a substitute.
2. Proposal not active (unknown / expired / attempts exhausted) → `410 proposal_dead`.
3. `command_id` empty, or `tab_id` / `session_id` not matching the proposal →
   `400 bad_request`.
4. Proposal status `rejected` → `409 stale_approval`.
5. An execution record already exists for this `Idempotency-Key`:
   - same `proposal_id` → **replay**: `200` + `Idempotent-Replay: true` (see below);
   - different `proposal_id` → `409 stale_approval`.
6. Status not `proposed` (already executing under a different key) → `409 stale_approval`.
7. `risk: "danger"` and `confirm` (spaces stripped) ≠ `confirm_expected` →
   `422 confirm_mismatch` with `attempts_left` decremented. The client's own `attempts`
   field is ignored.

First successful dispatch → `200`:

```json
{"status":"executing","command_id":"…","proposal_id":"…","started_at":1795738160000}
```

`started_at` is epoch milliseconds.

### Idempotent replay

Re-sending the same `Idempotency-Key` for the same proposal returns, while the proposal is
still active:

```
HTTP/1.1 200
Idempotent-Replay: true
{"status":"executing","command_id":"…","replay":true}
```

- No new execution record is created — `store.dispatchCount` stays at 1 (asserted).
- The replay path runs **after** the active-proposal check, so a replay stops working the
  moment the proposal expires (`410 proposal_dead`), even though the execution was recorded.
  Replay works *at* the TTL boundary (`at === expires_at`) but not one millisecond past it.
- No `confirm` is needed on a replay.

### `Idempotency-Key` vs `command_id`

These are **two independent identifiers**:

- `Idempotency-Key` (header) is the dedupe key: it is what the relay stores in the execution
  map and what a replay must repeat.
- `command_id` (body) is the client's identifier for the command, echoed back in the
  response and stored in the execution record.

The relay does **not** require the two values to be equal. Measured: a dispatch with
`Idempotency-Key: KEY-BBB` and `command_id: CMD-AAA` returns `200`. Convention for clients
is to send the command id as the header value, which is what makes the two look identical in
practice — but a mismatch is accepted, and nothing keys on `command_id`.

> Correction note: `smartssh/relay/README.md` previously stated dispatch "requires
> `Idempotency-Key` matching `command_id`". The implementation never enforced that; the
> README was corrected in the same change that added this contract.

## Proposal state machine

```
                  ┌──────────── reject ────────────► rejected ──┐
   create ──► proposed                                            │
                  └── dispatch (+confirm if danger) ─► executing  │
                                                            │     │
   TTL 120 s elapsed, or attempts_left == 0 ──► dead (410 proposal_dead, terminal)
```

- `executing` and `rejected` are terminal for dispatch purposes; `rejected` is terminal for
  everything except repeated (idempotent) rejections.
- A dead proposal is terminal and its four-digit code is never reused.

## Retention and privacy

The relay is a metadata ledger, not a log sink.

| Stored | Not stored |
| --- | --- |
| `tab_id`, `session_id`, `line_count`, `truncated_lines`, `redacted_segments`, `severity`, `range`, `at` | any terminal text that was not redacted **and** consented to (see [v3 context text retention](#v3-context-text-retention-consent-gated-read-once)) |
| `proposal_id`, `risk`, `status`, `expires_at`, `attempts_left`, `rejection_reason` | any mask contents (only `masks.length` is checked) |
| `command_id`, `proposal_id`, `started_at` per execution | anything on disk |

Two precision points:

- **No unredacted or unconsented terminal text and no mask are retained.** `text` is used to
  validate the window and then discarded; the store keeps counters only. The one exception is the
  consent-gated, read-once window described in
  [v3 context text retention](#v3-context-text-retention-consent-gated-read-once), which is off by
  default and can be switched off entirely with `RELAY_TEXT_RETENTION=0`. `masks` is validated as an array and its
  length compared with `redacted_segments`; the mask spans themselves are never stored.
- A proposal record does hold the proposed `command` string **in memory** for the proposal's
  lifetime, because that is what the client proposed and what a dispatcher must later
  match. No route returns it. Everything is process memory, so it is gone after a restart.

Security notes: bind to loopback or put TLS in front; the token is compared in constant
time; there is no rate limiting, no per-tab authorisation and no persistence.

## Dev-only fault injection

Set `RELAY_DEV=1` **before importing** `server.mjs` (the module is conditionally imported at
module load) to enable `POST /__fault`:

```json
{"route":"/v1/command.dispatch","mode":"status","status":500,"delay_ms":0}
```

- `mode`: `status` (arbitrary status, defaults 500), `timeout` (never responds; holds the
  socket until the client aborts), or `body` (substitutes a JSON body).
- `route` must start with `/v1/`; `delay_ms` ≤ 2 147 483 647.
- A fault fires **once** for its route and is then removed.
- Without `RELAY_DEV=1`, `/__fault` is `404 not_found`; the module is never loaded in
  production.

## Tab liveness: a stale tab is pruned (contract v60+)

`last_seen` moves on `POST /v1/context.push` and on `POST /v1/tabs/:tab_id/heartbeat` (the app beats
every ≤ 5 s). **A tab whose `last_seen` is more than 60 s old is stale**, and the relay drops it:

- A sweep runs every 30 s and removes every stale tab, writing exactly one JSON line to stderr per
  tab: `{"evt":"relay.tab.pruned","tab_id":"…","reason":"stale","age_ms":61234,"last_seen":…,"pruned_at":…}`.
  No token, no terminal text.
- Pruning also drops that tab's prompt history, its retained text window (v3) and its undelivered
  context requests. Pushed counters (`GET /v1/tabs/:id/context`) are kept: they describe a window
  that existed, not a route to the tab.
- `GET /v1/tabs` prunes before it answers, so the listing never offers a tab the relay considers dead.
- `POST /v1/proposal` and `POST /v1/context.request` prune before deciding where the item goes:

| Target of the request | Answer |
| --- | --- |
| registered and fresh | `200`, addressed to that tab (unchanged shape) |
| stale/pruned id, exactly one tab online | `200`, **retargeted** to that tab: the body adds `tab_id`, `session_id` (proposal only), `retargeted_from` and `hint` |
| stale/pruned id, no tab or several tabs online | `404 tab_offline` with `tab_id`, `online_tabs`, `hint`; **nothing is stored** |
| an id the relay has never seen while at least one tab is online | `404 tab_offline` with `online_tabs` and `hint` (a typo is not retargeted) |
| an id the relay has never seen and no tab is online | `200`, stored as before — the app may still be registering |

The retarget exists because of a real failure: the ledger kept `5f04bb36…`, a tab whose app instance
was gone. A proposal for it answered `200`, was never polled by any app, and the proposal bar never
appeared; only restarting the relay (which empties the store) cleared it. With this rule the same
proposal reaches the one live tab, and the response says so instead of returning a silent `200`.

## Non-requirements (things the relay does not enforce)

Listing these keeps client authors from inventing guarantees:

- `Idempotency-Key` ≠ `command_id` is accepted (see above).
- No authentication beyond the single shared bearer token; no per-tab or per-session scope.
- No ordering or delivery guarantee for `context.push`; the last push per tab wins and
  replaces the previous metadata.
- No execution: the relay never spawns a process, and it does not verify that a command was
  actually run.
- No persistence, and no retention limits other than process lifetime. A retained window (v3) is
  additionally bounded to 120 s, one read, 200 lines and 32768 bytes.

## Running the tests

From the repository root:

```sh
node smartssh/relay/relay.test.mjs              # 37 tests, exit 0
node smartssh/relay/relay-ledger-prune.test.mjs # stale-tab prune + retarget/404 (6 tests, exit 0)
```
