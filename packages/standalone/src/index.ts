// Standalone defaults for the host interfaces of spec/v1.md section 14
// (THE-1924). Nothing here reaches outside the board: a deployment that
// integrates with Reliquary-TC replaces these (THE-1925).
//
//   Interface         Default
//   token check       staticTokens (hashed key list) or jwtTokens (any OAuth issuer)
//   edge-kind policy  a config file of AuthZEN-shaped rows (loadConfig, configEvaluator)
//   admission         admitAll (quotas are THE-1934)
//   approval gate     allow all, or deny listed kinds (approvalGate)
//   receipt signer    the board's own Ed25519 seed, kept by the host (no code
//                     needed); a host-held key goes in the hosts' `signer` option
//
// Bun host:
//
//   const config = loadConfig(readFileSync("board.json", "utf8"));
//   const host = await BoardHost.start({ dir, wasm, policy: () => standalonePolicy(config) });
//   const tokens = staticTokens(JSON.parse(readFileSync("tokens.json", "utf8")));
//   Bun.serve({ fetch: mcpHandler({ host, authenticate: authenticate(tokens) }) });
//
//   The Bun MCP handler does not know which board a request is for, so a
//   token restricted with `boards` is refused unless the endpoint serves
//   one board and says so: authenticate(tokens, boardResourceUrl).
//
// Durable Object host:
//
//   export const Board = boardObject({ wasm, policy: () => standalonePolicy(config) });
//   // Built once at module scope, so the remote key set is fetched and cached once.
//   const validate = resourceValidator(jwtTokens({ issuer: ISSUER, jwks: new URL(JWKS) }));
//   export default boardWorker({
//     boards: (env) => env.BOARDS,
//     authorizationServers: () => [ISSUER],
//     validateToken: () => validate,
//   });

export * from "./policy";
export * from "./tokens";
