// Standalone defaults for the host interfaces of spec/v1.md section 14
// (THE-1924). Nothing here reaches outside the board: a deployment that
// integrates with Reliquary-TC replaces these (THE-1925).
//
//   Interface         Default
//   token check       staticTokens (hashed key list) or jwtTokens (any OAuth issuer)
//   edge-kind policy  a config file of AuthZEN-shaped rows (loadConfig, configEvaluator)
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
//   const config = loadConfig(readFileSync("board.json", "utf8"));
//   const tokens = staticTokens(JSON.parse(readFileSync("tokens.json", "utf8")));
//   // `tokens` lets the policy warn about subject "*" rows (F-05).
//   const host = await BoardHost.start({ dir, wasm, policy: () => standalonePolicy(config, { tokens }) });
//   const check = authenticate(tokens);
//   const mcp = mcpHandler({ host, authenticate: check });  // @caravanserai/core/mcp
//   const home = homeHandler(host);                         // @caravanserai/core/home
//   // The wake stream knows its board, so a token restricted with `boards`
//   // is checked against that board's resource (`origin` is this server's).
//   const wake = wakeHandler({                                // @caravanserai/core/wake
//     host,
//     authenticate: (token, board) => authenticate(tokens, `${origin}/boards/${board}`)(token),
//   });
//   Bun.serve({
//     websocket: wake.websocket,
//     async fetch(req, server) {
//       const r = await wake.fetch(req, server); // the partyline wake stream
//       if (r !== undefined) return r ?? undefined; // null: upgraded
//       return (await home(req)) ?? mcp(req);
//     },
//   });
//
//   The Bun MCP handler does not know which board a request is for, so a
//   token restricted with `boards` is refused unless the endpoint serves
//   one board and says so: authenticate(tokens, boardResourceUrl). The wake
//   stream above already checks against its board's resource.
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

export * from "./policy";
export * from "./tokens";
