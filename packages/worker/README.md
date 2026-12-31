# @caravanserai/worker

The Durable Object host for caravanserai boards (THE-1922). Each board is one SQLite-backed Durable Object, named by its board id. It runs the same wasm core and write path as the Bun host (`@caravanserai/core/board`), on `ctx.storage.sql` inside `transactionSync`.

## Deploying

The entry module exports the board object class and the Worker:

```ts
import wasm from "./caravanserai_core_wasm.wasm"; // target/wasm32-unknown-unknown/release
import { boardObject, boardWorker } from "@caravanserai/worker";

export const Board = boardObject({ wasm, policy: (board, env) => policy });

export default boardWorker({
  boards: (env) => env.BOARDS,
  origin: "https://boards.example.com", // where this deployment is served
  authorizationServers: (env) => [env.ISSUER],
  validateToken: (env) => env.AUTH_SERVER.validateToken,
});
```

The class needs the SQLite backend (`new_sqlite_classes`) and the `nodejs_compat` flag (the agents SDK uses `AsyncLocalStorage`). `test/fixture` is a working example. Create boards with `createBoard(env.BOARDS)`. There is deliberately no HTTP route for it. An object stores nothing until its board is created or prepared for import, so a request for an unknown board leaves its storage empty.

A policy that brings no `admission` gets `HOSTED_LIMITS` from `@caravanserai/core/admission`. A policy that brings one, as `standalonePolicy` does by default, is used as it is, so limits are never counted twice. `boardObject({ admission: false })` turns the default off.

`policy` can also be a `PolicySource`, as `storedPolicy` in `@caravanserai/standalone` makes: a document kept in a store of yours, which each object reads again when a call comes and its last read is older than `maxAgeMs` (30 seconds by default). The read is awaited before the synchronous part of a call, never inside a write. If a read fails or the document has a mistake, the last good one that the board has read stays in force. It is kept in the object's own table too (`_cv_host`, row `policy`), so it outlasts hibernation; a move does not export it. With no document at all the board runs no call. `staticTokens` takes a function for the token list in the same way, asked at every check. [Change tokens and the policy without a deploy](../../docs/hosts/durable-object.mdx) has a whole example.

## Routes

Each board is an OAuth protected resource, `{origin}/boards/{board}`, and so is its MCP endpoint, `{origin}/boards/{board}/mcp`. A token is bound to one board through its audience: one for the board's address is good at every endpoint, one for the MCP endpoint's address only there. On the MCP endpoint `validateToken` is asked about the board's address first, then about the endpoint's own. `OAuthResourceServer` (workers-oauth-provider) checks the token before anything else runs, with these exceptions: `/boards/{board}/home` and `/boards/{board}/.well-known/agent-card.json` are served with no token and no `Origin` check. Every other request under a board is first refused if its `Origin` is not allowed (`allowedOriginHostnames`; 403, or close code 4403 for a WebSocket). Then the Worker asks the board object `moved()` (spec section 10, step 1), so a moved board answers 409 `moved` whatever the token. The resource server publishes each resource's RFC 9728 metadata at `/.well-known/oauth-protected-resource` followed by the resource's path, and a 401 points to the document of the resource that was asked for.

| Path | Serves |
| -- | -- |
| `/boards/{board}/mcp` | The eleven tools of spec section 11. The agents SDK's `createMcpHandler` builds an SDK v2 server for each request. It takes a body of at most 4 MiB, the SDK's own limit, and answers a larger one with 413. |
| `/boards/{board}/partyline/wake/{agent}` | The agent's wake events (spec section 9.3), over the partyline v1 protocol. |
| `/boards/{board}/home` | The board's newest home record (spec section 12.3), with no token. 404 for a board not hosted here. |
| `/boards/{board}/a2a` | The board's cards as A2A tasks (spec section 13): A2A 1.0 JSON-RPC, `GetTask` and `ListTasks`, read-only. The other A2A 1.0 methods get `UnsupportedOperationError` (-32004); unknown method names get -32601. 404 for a board not hosted here, before the token check. |
| `/boards/{board}/.well-known/agent-card.json` | The board's A2A Agent Card, with no token. Its endpoint is `{origin}/boards/{board}/a2a`. 404 for a board not hosted here. |

The A2A endpoint and its rules (versions, visibility, errors, signing) are shared with the Bun host and described in [`@caravanserai/core`](../core/README.md#a2a-projection). The Worker calls the board object's `cards` RPC with the authenticated agent id. To sign Agent Cards, pass `cardSigner: (env, board) => ({ kid, sign })`, with a key of their own: never the board key, which signs receipts, home records and move exports only. `agentCard: (env, board) => ({ name, description, provider })` sets what the card says.

`origin` is the `boardWorker` option of that name, required: this deployment's public origin, as a string or as `(env) => string | undefined`. Home locators, token audiences, the resource metadata and the Agent Card's endpoint are all built from it, whatever hostname a request comes to. A missing or malformed origin throws when the Worker is constructed (a malformed one from a function, at the first request). A function that finds nothing set is for local development: requests to `localhost`, `127.0.0.1` or `[::1]` are then served at their own origin, any other gets a 500 naming the option, and `/home` signs no record, because a record is permanent.

The agent id is the token's subject by default (override it with `identify`). It must match the agent_id grammar, else the token is refused. The tools pass that agent id to the board object over RPC, or, for an `inbox` call that waits, in a request that the Worker makes itself. No header that a client sends reaches the object. A tool call that names another board is refused with `wrong_board`.

## Moving a board

The operator moves a board over RPC (spec section 12.4), never through a tool: `prepareImport()` on the new home's object makes a one-off X25519 key and returns its public half with that home's `maxExportBytes`, `x25519:...;max-export=8388608`. `move(locator, from, to)` on the old home (`from` is its own locator, so a move to itself is refused; `to` is that key) drains the cascade queue, checks the export's size, commits `board.move`, cancels the expiry job and closes the wake sockets, and returns the export, the new home record and the sealed seed (absent when a host signer holds the key). `import(board, export, locator, sealedSeed?)` on the new home's object creates the board with that seed (or the deployment's signer key) and verifies and loads the export in one transaction, so a refused import leaves nothing but the import key. `releaseKey()` on the old home then deletes the seed; it refuses a board that has not moved. Until then, repeating `move` with the same locator exports the board again (for an operator whose export failed); another locator is refused with `moved`. The seed never leaves an object in plaintext: `sealedSeed` opens only with the new home's import key, for that board and `locator`. A lease job that finds the board moved ends quietly.

A moved board takes no more writes, so `move` first works out the size of the export and refuses with `export_too_large` (`details.limit`) if the export could not be handed over, or is more than the new home's key says it takes. The board then stays as it was. The limit is `boardObject`'s `maxExportBytes`, 8 MiB by default. A Bun home reads the limit in the key too. Two platform limits set it: one RPC answer carries 32 MiB, so the option goes up to 31 MiB, and an isolate has 128 MB of memory, of which, as measured on exports of about 8 MiB, an export took up to 6 times its size and an import up to 9 times. Raise it only when both homes' objects have that memory to spare. Repeating the move of a board that has already moved is never refused for size.

A moved board is read from its store alone, without its key. After the `Origin` check and before the token check, the Worker asks the object `moved()` and answers every request under the board except `/home` (the Agent Card and the A2A endpoint included) with HTTP 409 `moved` and `details.home` (a WebSocket upgrade is closed with 4403). The old home keeps serving its record naming the new home. `test/fixture` serves two homes (the root and `/b`) to move boards between, and a third (`/s`) for the boards a host signer signs for.

## Lease expiry

Lease expiry runs on the agents Lifecycle job queue. One job, `lease-expiry`, is re-timed to the core's `next_expiry` after every write. When it fires it expires passed leases in batches of 64, drains the cascades they queue, and reschedules itself. Lifecycle owns the alarm, so expiry runs with no request to drive it and survives the object leaving memory.

Message idempotency comes from the core's duplicate check, not from `agents/tasks`.

## Wake events

The hub (`@caravanserai/core/hub`, shared with the Bun host) is the server side of the [partyline](https://github.com/sagikazarmark/partyline) v1 wire protocol, written in TypeScript, so the Rust daemon uses `partyline-client` unchanged. `partyline-worker` itself is a workers-rs crate, and decision R2 keeps workers-rs out of the board object.

The hub works as follows:

- **Channels.** It runs in log mode, with one channel per recipient agent.
- **Storage.** Events are stored in the board's own SQLite in the same turn as the write that produced them.
- **Retention.** A channel keeps 1,000 events or 24 hours, whichever is smaller. A reconnect can replay up to 1,000 missed events.
- **Heartbeat.** The `ping` heartbeat is answered without waking the object.
- **Expiry.** A stream ends with the token that opened it. The Worker passes the token's `expiresAt` to the object, which keeps it with the socket, across hibernation, and closes the stream with 4401 when it passes. The `wake-expiry` job does this on the same alarm as lease expiry, and every publish checks too.
- **Longest life.** Every stream also ends after `wakeStreamMs`, 10 minutes by default, with 1012. The client reconnects with its cursor and the Worker checks its token again, so the stream of a removed token ends. The time is kept with the socket like the expiry. A stream that an older build opened has none, and ends when its object first wakes on the new code.
- **Tokens.** Browsers cannot set headers on a WebSocket, so the token may come in the `token` query parameter. The Worker removes it before the request reaches the object.

## Waiting `inbox` calls

The Worker holds an `inbox` call with `wait_ms` (spec section 11, `src/held.ts`). It asks the board object with a WebSocket upgrade. The object answers with the page if something is new, and else accepts the socket with the hibernation API, in the same synchronous task as the read, so no delivery falls between the two. The socket carries nothing. The object closes it when a delivery to the agent is stored, when the board moves, or when the agent has more calls than `heldCalls` allows and this is the oldest. The Worker ends the wait too, when its time is over or the token expires, and when Cloudflare tells it that the client left. That needs compatibility date 2026-11-17 or later, or the flag `enable_request_signal`. Without it, the call of a client that left may keep its place until its time is over or later calls push it out. The tests do not cover a client that leaves: `wrangler dev` gives no such signal.

After the wait the Worker makes the token check again, with the same request but for its body, and then reads the inbox with a new stub: the one from before the wait is of no use if the object was reset. The check runs inside the tool call and refuses the call only, since `createMcpHandler` has already sent the 200 to a client of protocol 2025-11-25 or older.

These sockets have the agent's tag, like its wake streams, and are told apart by their attachment (`src/wake-expiry.ts`). They get no wake events, do not count for `wakeConnections` and set no alarm.

## Store schema version

The core stamps every board store with its schema version (`meta.schema_version`, THE-1935) when the board object loads it, inside the init transaction. A store with no version is stamped as the baseline without rewriting data. A store a newer build stamped is refused before the core changes any board table (the host's own key table is created with `IF NOT EXISTS` before that), with a message naming both versions; the object reports it as unavailable. Migrations run in the same transaction and never change what a receipt covers, so every receipt still verifies.

## Metrics and traces

Spans work as on the Bun host. The board object traces each write as `caravanserai.board.<op>` and the Worker traces each MCP tool call as `caravanserai.<tool>` (a SERVER span), through `@opentelemetry/api` only. With no tracer provider registered these spans are no-ops. A deployment that wants them registers a provider in its entry module (`trace.setGlobalTracerProvider`), or relies on the platform's own tracing. `test/fixture` registers a recording provider to check that the API runs in workerd.

This host has no Prometheus recorder and no `/metrics` route, by design:

- **Counters would lie.** A recorder lives in one isolate's memory. Each board is its own object, objects move between isolates and machines, and an isolate is evicted when idle, so its counts reset without notice. A scrape would see one isolate's partial, resetting numbers.
- **Nothing to scrape.** A Durable Object has no listener of its own. A route on the Worker reaches one object per request, not the whole deployment.
- **The platform already counts.** Workers metrics and Workers Logs give requests, errors and CPU time per Worker and per Durable Object. Per-board counts are already in each board's own store: its receipts are its committed writes, and its `_pl_events` table holds its recent wake events.

A deployment that needs custom counters can write them from its own code to Workers Analytics Engine, using the same names and closed label sets as `@caravanserai/core/metrics` (see the core README). The recorder there is Workers-safe, so a later change can feed one into the board object if a sink is added.

## Tests

The hub's protocol rules are tested on `bun:sqlite` in `packages/core/test/hub.test.ts`. `test/worker.test.ts` runs `test/fixture` under `wrangler dev` (local workerd) and drives it with the MCP SDK client and real WebSockets. It needs the release wasm build and Node, because wrangler will not forward requests when it runs under Bun. The fixture's home B signs its Agent Cards with a test-only card key; home A serves them unsigned.
