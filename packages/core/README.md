# @caravanserai/core

The TypeScript side of the board core: the wasm loader, the board shell, the Bun host and the transports both hosts share.

| Import | What it is |
| --- | --- |
| `@caravanserai/core` | The wasm loader and its JSON ABI. |
| `@caravanserai/core/board` | The board shell over any synchronous SQLite store. |
| `@caravanserai/core/host` | `BoardHost`, the Bun host: many boards, one SQLite file each. |
| `@caravanserai/core/mcp` | The MCP endpoint (the eleven tools) for the Bun host. |
| `@caravanserai/core/home` | `GET /boards/{board}/home`, the tokenless home record route. |
| `@caravanserai/core/resource-metadata` | `resourceMetadataHandler`, the OAuth protected resource metadata (RFC 9728) of the boards' MCP endpoints on the Bun host, for tokens from an OAuth issuer. |
| `@caravanserai/core/wake` | The partyline wake stream for the Bun host. |
| `@caravanserai/core/hub` | The partyline v1 hub, shared by the Bun and Durable Object hosts. |
| `@caravanserai/core/hold` | What a host needs to hold an `inbox` call that waits for a delivery. Workers-safe. |
| `@caravanserai/core/origin` | The `Origin` check of the MCP, A2A and wake endpoints of both hosts. Workers-safe. |
| `@caravanserai/core/metrics` | The metrics recorder and its Prometheus text exposition. Workers-safe. |
| `@caravanserai/core/metrics-endpoint` | `serveMetrics`, the optional `/metrics` scrape endpoint for the Bun host. |
| `@caravanserai/core/export-size` | The size of a board's export, for the check both hosts make before a move. |
| `@caravanserai/core/federation-endpoint` | `serveFederation`, the loopback endpoint the home machine's daemon hands federated frames to. |
| `@caravanserai/core/telemetry` | OpenTelemetry spans around MCP tool calls and board writes. Workers-safe. |
| `@caravanserai/core/a2a` | The outward A2A projection: cards as tasks, the Agent Card, and the Bun host's A2A handler. Shared with the Durable Object host. |
| `@caravanserai/core/wasm` | `wasmUrl`, where the compiled board core is: the release build in the workspace, the bundled file in the published package. |

## Wake events

Spec section 9.3. An agent subscribes to its own wake events at:

```
GET /boards/{board}/partyline/wake/{agent}?v=1[&cursor={epoch}.{seq}]
```

This is a [partyline](https://github.com/sagikazarmark/partyline) v1 WebSocket in log mode, with one channel per recipient agent. The per-machine daemon reads it with `partyline-client`, the same way on both hosts.

- **Token.** The token is the one the board's tools take. It goes in the `Authorization` header, or in `?token=` for clients that cannot set headers. The handler never logs it, but proxies and access logs may record query strings, so prefer the header where the client can set one.
- **Storage.** Each event is stored in the board's own SQLite, in the same transaction as the write that produced it. It is sent once that write has committed. A refused write sends nothing.
- **Retention.** Each append trims the channel to its last 1,000 events and drops events older than 24 hours; whichever limit is reached first wins. Trimming happens only on append, so an idle channel can hold older events until its next one. A reconnect replays the missed events still kept, or gets `reset` when some are gone.
- **Heartbeat.** The text `ping` is answered with `pong`.
- **Refusals.** A refused stream is accepted, then closed: 4400 for a malformed request, 4401 for a missing, refused or expired token, 4403 for an `Origin` that is not allowed (`origin refused`), another agent's channel, an unknown board or a moved board, 4426 for another protocol version, and 1011 when the token check or the board fails. The checks run in the Durable Object host's order.
- **Expiry.** An open stream closes with 4401 at the `expiresAt` its token check returned (a JWT's `exp`). The client reconnects with a new token, from its cursor. A token without an expiry keeps its stream open.
- **Revocation.** A check that can change its mind returns a `standing` too. An open stream closes with 4401 as soon as `standing.current()` no longer accepts the token. The handler asks again when the stream opens, so a token revoked while it connects gets no stream. `liveTokens` in `@caravanserai/standalone` does this for a static list, and `jwtTokens` with `liveRevocations` for JWTs.
- **Moves.** Moving a board closes its open wake sockets with 4403.

One `Bun.serve` serves MCP, the home route, the A2A projection and the wake stream:

```ts
const wake = wakeHandler({ host, authenticate });
const home = homeHandler(host);
const a2a = a2aHandler({ host, authenticate, locator });
const mcp = mcpHandler({ host, authenticate });
Bun.serve({
  maxRequestBodySize: 2 * MAX_BODY_BYTES, // from @caravanserai/core/mcp; Bun's default is 128 MiB
  idleTimeout: 75, // an `inbox` call may wait for 50 seconds; Bun's default is 10
  development: false, // an error page would show source code to whoever caused it
  websocket: wake.websocket,
  async fetch(req, server) {
    const r = await wake.fetch(req, server);
    if (r !== undefined) return r ?? undefined; // null: upgraded
    return (await home(req)) ?? (await a2a(req)) ?? mcp(req);
  },
});
```

`wakeHandler`'s and `a2aHandler`'s `authenticate` are also given the board, so a deployment can check a token against that board's resource; so is `mcpHandler`'s when it has the `board` option, which makes it serve that board only. The check returns the agent id, or `{ agent, expiresAt?, boards?, standing? }`: a token with `boards` is refused on any other board, and an MCP call that names one gets `wrong_board`. `mcpHandler` asks its check once more for an `inbox` call that waited, before it gives the page, so the check must accept the same token twice. With an OAuth issuer, give `mcpHandler` its own public address as `resource`: a 401 then names the document that `resourceMetadataHandler` serves for it ([Tokens from an OAuth issuer](../../docs/hosts/bun.mdx)). Pass `a2aHandler` the same `locator` as the `BoardHost`, so each Agent Card names the board's public endpoint.

`mcpHandler`, `a2aHandler` and `wakeHandler` answer 403 to a request whose `Origin` is not on `localhost`, `127.0.0.1` or `[::1]`, before they look at anything else. A WebSocket is accepted, then closed with 4403. A request without an `Origin` passes, and most agents send none. `allowedOriginHostnames` replaces these hostnames with a list of yours: give all three the same. An `Origin` of `null` or `file://` is always refused. The Agent Card and the other handlers have no such check.

The MCP and A2A handlers read at most `MAX_BODY_BYTES` (4 MiB) of a request, and the MCP handler at most 512 KiB of one without a token; a larger body gets 413 `too_large`. Give `Bun.serve` twice that limit, as above: Bun refuses a body over its own limit before a handler runs, with an empty 413 or a closed connection. Failures on the host's side reach callers as fixed messages, with the details in each handler's `onError`.

## A2A projection

Spec section 13 (THE-1930). Outside A2A agents read a board's cards as A2A tasks. The projection is read-only: cards go out, nothing comes in.

| Path | Serves |
| -- | -- |
| `GET /boards/{board}/.well-known/agent-card.json` | The board's Agent Card, with no token. |
| `POST /boards/{board}/a2a` | A2A JSON-RPC 2.0. Needs a token for the board: one for the MCP endpoint's own address is refused. |

The wire format is the released A2A 1.0 (the protocol's latest release; there is no 1.1 yet). Requests must send `A2A-Version: 1.0`. A2A reads a missing header as 0.3, which this endpoint does not speak, so it answers `VersionNotSupportedError` (-32009).

- **Methods.** `GetTask` (by card id) and `ListTasks` (most recently updated first, then by card id; at most 100 a page, default 50; filters `status` and `contextId`). `SendMessage`, `SendStreamingMessage`, `CancelTask`, `SubscribeToTask`, the push notification methods and `GetExtendedAgentCard` are not supported by this read-only endpoint: they get `UnsupportedOperationError` (-32004) and write nothing. Other method names get -32601. Batches and notifications are refused with -32600. `statusTimestampAfter` gets -32004, because a card keeps no status timestamp.
- **Projection.** A card is a Task: its id is the card id, its `contextId` is the board, its state is the card state in A2A 1.0 form (`working` is `TASK_STATE_WORKING`). `auth-required` and `unknown` never occur. `metadata.caravanserai` holds the board, `generation` (send it back as `card.generation` through the board's tools; A2A has no write precondition), the title and the owner. Cards have no message history or artifacts, so tasks have none.
- **Who sees what.** An agent sees the same cards as through the board's read tools, but not all that `get_card` shows: `body`, prerequisites and `lease_expires_at` are left out. As a party to a card (its owner, reviewer, or holder) it sees the card's record: `lease_epoch`, `reviewer`, `holder` and `awaiting` are added to the metadata. A card in its `ready` list shows only what `ready` shows. Any other card is `TaskNotFoundError`, the same as a card that does not exist. A passed lease shows as released, the way `ready` counts it.
- **Errors.** JSON-RPC errors come back with HTTP 200. A host failure is -32603 with a fixed message; the details go to `onError`. A read over the agent's read limit is -32603 too (A2A files it under system errors), with an `ErrorInfo` whose `reason` is `RATE_LIMITED` and a `RetryInfo` with how long to wait.
- **Agent Card signing.** Optional. The board key signs receipts, home records and move exports only (spec section 8.3), so cards get a key of their own: pass `cardSigner`. It needs `locator`: a signed card never names an address taken from the request, so `a2aHandler` throws without it. The signature is a JWS (`alg` EdDSA, `typ` JOSE, your `kid`) over the RFC 8785 form of the card without `signatures` (A2A section 8.4). `verifyAgentCard` checks one.
- **Moves and unknown boards.** A moved board answers both paths with 409 `moved` before the token check, as the MCP endpoint does. The `Origin` check of the A2A endpoint comes before that. A board this host does not have gets 404 `wrong_board`.

## Federation

Spec section 12.5 (THE-1929). A board whose home is an iroh locator takes frames from other machines over iroh. The home machine's daemon terminates iroh and checks each frame: its signature by the sending machine, its size, its clock and replay window, its `to`, and that the board is one this home serves. It then hands the frame's work to the Bun host on a loopback endpoint:

```ts
import { federationSecret, serveFederation } from "@caravanserai/core/federation-endpoint";
const secret = federationSecret(join(dir, "federation.secret")); // the daemon reads the same file
serveFederation({ host, secret, port: 7466 });
```

`POST /federation` takes one JSON object:

| `op` | Members | Runs |
| --- | --- | --- |
| `forward` | `machine`, `agent`, `envelope` (the envelope's JSON text) | `host.forward`: the write path, with peer policy in place of the token check |
| `query` | `board`, `machine`, `agent`, `tool` (`inbox`, `ack`, `ready`, `get_card`, `list_cards` or `whoami`), `args`? | `host.query`: peer policy first, then the tool, or `bad_request` for any other; every answer stays within the frame limit |
| `home` | `board` | `host.home`: the board's newest home record |

Status 200 means the body is the board's answer (`{"ok"}`, `{"duplicate"}`, an error body or `{"host_error"}`) for the daemon's reply frame. A `host_error` has a fixed message; the details go to the `onError` option (default `console.error`). Any other status is the endpoint's own: 401 for a request that is not signed with the secret, 403 for a foreign Host header, 400 for a malformed request, 413 past the size limit.

`GET /federation/events` streams the host's wake events (`host.subscribe`) as JSON lines, each behind its MAC and a space. The stream opens with an empty line and sends one about every 15 seconds while idle, so the daemon sees the connection is alive. A reader too slow to keep 1000 events buffered loses events, not the stream: events are hints, and the daemon sends them to the machines reading for each agent, only the newest for an agent when several wait (spec section 12.5, "Wake events").

- **Peer policy.** The board's `Policy.peer(machine, agent)` decides whether a machine may speak for an agent. No `peer` denies every federated call; a `peer` that throws fails the call as a host error, and nothing is written. `standalonePolicy` and `livePolicy` build one from the config's `peers` rows (`@caravanserai/standalone`).
- **Check 7.** A board this host never served is refused with `wrong_board`, a moved one with `moved`, before peer policy runs.
- **Local only.** The endpoint binds a loopback address and refuses any other. The Host header must be a loopback name, against DNS rebinding.
- **Signed both ways.** The secret is the key both sides sign with (HMAC-SHA256) and is never sent, so a program that takes the port while the host is down does not learn it. `Authorization: Caravanserai <time>.<nonce>.<body hash>.<mac>` covers the method, path, time, nonce and body, and is taken once, within 30 seconds of its time, by a host that was running then. Each answer carries its own MAC in `x-caravanserai-mac`, over the request's nonce, the status and the body. The MAC of an event line covers the nonce and the line's number, so a line cannot be changed, repeated or left out unnoticed. `crates/daemon/src/federation/link.rs` has the exact format. `federationSecret` creates the secret once (32 random bytes, owner-only file) and never overwrites it. On Unix it throws, and writes no secret, where the file system cannot keep the file owner-only.

## Store schema version

The core owns the board schema, so it owns its version. Every board store records it in `meta` under `schema_version`. `init`, which both hosts run in one transaction each time they open a board, brings the store to the core's `SCHEMA_VERSION`:

- A store with no version (made before versions existed) is treated as the baseline, version 1, and stamped. The baseline only creates what is missing; no data is rewritten.
- Later migrations run in order, forward only, in the same transaction, and stamp each version as it completes.
- A store at a newer version than the core knows is refused before the core changes any of the board's tables. (The host's own wake tables are created with `IF NOT EXISTS` when it opens the file.) The Bun host lists it in `unavailable()` with a message naming both versions.
- Spec section 15: a migration may not write to `messages`, `receipts` or `meta`, which hold what receipts cover and the chain head. The core refuses such a statement before running it, and its tests run every migration over a store with a receipt chain and verify the chain byte for byte.

The hosts' own tables (`_cv_host`, the hub's `_pl_channels` and `_pl_events`) are not part of the board schema and are not versioned.

## Metrics and traces

The conventions follow Reliquary-TC's observability strip.

**Metrics.** `BoardHost` keeps a recorder (`host.metrics`; pass `metrics` to share one). It is always live and counts in memory. Every family is process-wide, and every label has a closed set of values; anything else is counted as `other`. No label carries a board id, card id, message id, agent id or token.

| Metric | Type | Labels |
| --- | --- | --- |
| `caravanserai_writes_total` | counter | `op` (init, send, forward, expire, cascade_next, ack, move, import), `outcome` (committed, duplicate, applied, refused, failed) |
| `caravanserai_write_refusals_total` | counter | `op`, `code` (the section 10 codes) |
| `caravanserai_receipts_total` | counter | none |
| `caravanserai_lease_expiries_total` | counter | `outcome` (committed, failed) |
| `caravanserai_cascades_total` | counter | `outcome` (committed, failed) |
| `caravanserai_wake_events_published_total` | counter | none |
| `caravanserai_wake_events_delivered_total` | counter | none |
| `caravanserai_wake_sockets` | gauge | none |
| `caravanserai_mcp_requests_total` | counter | `tool` (the eleven tools), `status` (ok, denied, error) |
| `caravanserai_mcp_request_duration_seconds` | histogram | `tool`; Prometheus default buckets. Without the time an `inbox` call was held for a delivery |

`denied` is a refusal in the 401, 403 or 429 class; `error` is any other refusal or a host failure. A request refused before any tool runs (no token, a bad token, a moved board) is not a tool call.

**Scrape endpoint.** Off unless the operator starts it, on its own listener:

```ts
import { serveMetrics } from "@caravanserai/core/metrics-endpoint";
serveMetrics({ metrics: host.metrics, bind: "127.0.0.1", port: 9464 });
```

`bind` has no default. A non-loopback bind is refused without a `token`, a bearer every scrape must then present (on a loopback bind too, once set). On a loopback bind the Host header must be a loopback name, the bind address or one of `allowedHosts`.

**Traces.** Through `@opentelemetry/api` only: no SDK or exporter is bundled, and spans are no-ops until the deployment registers a tracer provider (or passes `tracer` to `BoardHost.start`).

| Span | Kind | Attributes |
| --- | --- | --- |
| `caravanserai.<tool>` | SERVER | `caravanserai.tool`, `caravanserai.board`, `caravanserai.status`, `caravanserai.error_code`, `caravanserai.duration_ms`, and `caravanserai.held_ms` for an `inbox` call that was held, which `duration_ms` leaves out |
| `caravanserai.board.<op>` | INTERNAL | `caravanserai.op`, `caravanserai.board`, `caravanserai.status` (the write outcome), `caravanserai.error_code`, `caravanserai.seq` |

A failure sets the span status to ERROR with the error code as its only message: no exception event, no message text, no stack. `caravanserai.board` is set only for a well-formed board id. Tracing and counting never fail the call they observe.

## Tests

`test/wake.test.ts` drives the wake stream on a real `Bun.serve` and needs the release wasm build. `test/a2a.test.ts` covers the projection, Agent Card signing and the JSON-RPC surface; the conformance suite (`packages/conformance/src/cases/a2a.ts`) runs the A2A endpoints against both hosts. `test/hub.test.ts` checks the hub's protocol rules on `bun:sqlite`. `test/federation.test.ts` covers `forward`, `query`, peer policy (conformance 19 and 22 at the host) and the loopback endpoint.
