// Standalone defaults for the host interfaces of spec/v1.md section 14
// (THE-1924). Nothing here reaches outside the board: a deployment that
// integrates with Reliquary-TC replaces these (THE-1925).
//
//   Interface         Default
//   token check       staticTokens (hashed key list, read by loadTokens, or a function
//                     that gives it, for the Durable Object host), liveTokens
//                     (the same, replaceable while the Bun host runs) or jwtTokens
//                     (any OAuth issuer, with an optional revocation list)
//   edge-kind policy  a config file of AuthZEN-shaped rows (loadConfig, configEvaluator),
//                     in a standalonePolicy, or a livePolicy (the same, replaceable
//                     while the Bun host runs, with its limits and peers), or a
//                     storedPolicy (the same, read again from a store while the
//                     Durable Object host runs)
//   admission         Admission with the threat model's limits (THE-2002)
//   approval gate     allow all, or deny listed kinds (approvalGate)
//   peer policy       config `peers` rows: machine key_id to agent ids or
//                     `*@<suffix>` patterns, which match only agent ids with
//                     exactly one `@` (peerPolicy); none allows nothing
//   receipt signer    the board's own Ed25519 seed, kept by the host (no code
//                     needed); a host-held key goes in the hosts' `signer` option
//
// Bun host:
//
//   const readTokens = () => loadTokens(readFileSync("tokens.json", "utf8"));
//   const readPolicy = () => loadConfig(readFileSync("board.json", "utf8"));
//   const tokens = liveTokens(readTokens()); // tokens.replace(readTokens()) once the file has changed
//   // The check lets the policy warn about subject "*" rows (F-05).
//   const live = livePolicy(readPolicy(), { tokens: tokens.check }); // live.replace(readPolicy()), the same way
//   const host = await BoardHost.start({ dir, wasm, policy: live.policy });
//   // Every path names its board, so a token is checked against that
//   // board's resource (`origin` is this server's).
//   const check = (token, board) => authenticate(tokens.check, `${origin}/boards/${board}`)(token);
//   const home = homeHandler(host);                        // @caravanserai/core/home
//   const wake = wakeHandler({ host, authenticate: check }); // @caravanserai/core/wake
//   Bun.serve({
//     maxRequestBodySize: 2 * MAX_BODY_BYTES,              // @caravanserai/core/mcp
//     idleTimeout: 75,                                     // an `inbox` call may wait for 50 seconds
//     development: false, // an error page would show source code to whoever caused it
//     websocket: wake.websocket,
//     async fetch(req, server) {
//       const r = await wake.fetch(req, server); // the partyline wake stream
//       if (r !== undefined) return r ?? undefined; // null: upgraded
//       const h = await home(req);
//       if (h !== undefined) return h;
//       const board = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/mcp$/.exec(new URL(req.url).pathname)?.[1];
//       if (board) return mcpHandler({ host, board, authenticate: check })(req); // @caravanserai/core/mcp
//       return new Response("Not Found", { status: 404 });
//     },
//   });
//
//   With an OAuth issuer (jwtTokens), a client that signs in finds it through
//   resourceMetadataHandler (@caravanserai/core/resource-metadata). The MCP
//   handler then gets its own address, `${origin}/boards/${board}/mcp`, as its
//   `resource` option and as the resource of `authenticate`. The wake and A2A
//   handlers keep the board's address.
//
//   A handler with no `board` serves every board of the host. It takes
//   authenticate(tokens.check), which refuses a token restricted with `boards`,
//   since it cannot say which board a request is for.
//
// Durable Object host:
//
//   // Built once at module scope, so the remote key set is fetched and cached once.
//   // The agent id is `sub`, which the issuer sets (F-04).
//   const tokens = jwtTokens({ issuer: ISSUER, jwks: new URL(JWKS) });
//   const validate = resourceValidator(tokens);
//   export const Board = boardObject({ wasm, policy: () => standalonePolicy(config, { tokens, hosted: true }) });
//   export default boardWorker({
//     boards: (env) => env.BOARDS,
//     authorizationServers: () => [ISSUER],
//     validateToken: () => validate,
//   });
//
//   Or keep both in a store, here a KV namespace bound as STORE. Then neither
//   needs a deploy to change:
//
//   policy: storedPolicy((_board, env) => env.STORE.get("board.json"), { hosted: true })
//   validateToken: (env) => resourceValidator(staticTokens(async () => loadTokens((await env.STORE.get("tokens.json")) ?? "")))

export * from "./policy";
export * from "./tokens";
