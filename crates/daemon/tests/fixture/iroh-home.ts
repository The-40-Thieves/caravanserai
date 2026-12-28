// A real Bun host behind the daemon's home service, for the end-to-end
// federation test in ../iroh_conformance.rs (THE-2020). Run with bun from
// the repository root:
//
//   bun crates/daemon/tests/fixture/iroh-home.ts '<json>'
//
// where <json> is { "home", "peers": [[machine, agent], ...] }. No path comes
// from the command line: the host's directory is a new one under the system
// temp directory, removed on exit, and the wasm module is the release build
// in this repository's target directory. It starts a BoardHost whose boards
// live at `home` (an `iroh:` locator), creates one board, seeds it, serves
// the loopback federation endpoint and, for bob with the token "bob-token",
// the MCP server an HTTPS home has, and prints one JSON line:
// { "url", "mcp", "secret", "board", "key", "moved" }. It runs until its stdin
// closes. `moved` is a second board, empty, that has moved to another home.
//
// Seeded on the board, all sent by alice:
// - three messages to bob of about 200,000 bytes each, more than one
//   `answer` frame can carry (spec/v1.md section 12.5);
// - the card T1, owned by bob, ready to claim (bob is notified of it).
//
// The policy lists bob's edges, for `whoami`, and throws when it is asked for
// alice's.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Policy } from "../../../../packages/core/src/bun";
import { federationSecret, serveFederation } from "../../../../packages/core/src/federation-endpoint";
import { BoardHost } from "../../../../packages/core/src/host";
import { mcpHandler } from "../../../../packages/core/src/mcp";
import { createSealKey } from "../../../../packages/core/src/seal";

interface Args {
  home: string;
  peers: [string, string][];
}

const WASM = new URL("../../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "cv-iroh-e2e-"));

const args = JSON.parse(process.argv[2] ?? "") as Args;
const peers = new Set(args.peers.map(([machine, agent]) => `${machine} ${agent}`));

const edge: Policy["edge"] = (s, r, a) =>
  (s === "alice" && ((r === "bob" && (a === "message" || a === "card.notify")) || (r === "@board" && a === "card.create"))) ||
  (s === "bob" && r === "@board" && a === "card.claim");
edge.list = (agent) => {
  if (agent === "alice") throw new Error("the policy cannot say");
  return { edges: agent === "bob" ? [{ action: "send:card.claim", resource: "@board" }] : [], complete: true };
};

const policy = (): Policy => ({
  now: () => Date.now(),
  edge,
  admit: () => undefined,
  approve: () => ({ approval: "allow" }),
  peer: (machine, agent) => peers.has(`${machine} ${agent}`),
});

const host = await BoardHost.start({
  dir,
  wasm: readFileSync(WASM),
  policy,
  locator: () => args.home,
  warn: () => {},
});
const { board, key } = await host.create();

const sent = (r: unknown, what: string) => {
  if (!(r && typeof r === "object" && "ok" in r)) throw new Error(`seeding ${what}: ${JSON.stringify(r)}`);
};
for (const id of ["big-1", "big-2", "big-3"]) {
  const text = id.padEnd(200_000, ".");
  sent(await host.send("alice", { v: 1, board, message_id: id, kind: "message", recipient: "bob", payload: { text } }), id);
}
sent(
  await host.send("alice", {
    v: 1,
    board,
    message_id: "create-T1",
    kind: "card.create",
    recipient: "@board",
    card: { id: "T1" },
    payload: { title: "T1", owner: "bob" },
  }),
  "card T1",
);

const { board: moved } = await host.create();
await host.move(moved, `https://next.example/boards/${moved}`, (await createSealKey()).publicKey);

const secretFile = join(dir, "federation.secret");
const server = serveFederation({ host, secret: federationSecret(secretFile) });
const mcp = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: mcpHandler({ host, authenticate: (token) => (token === "bob-token" ? "bob" : undefined) }),
});
process.stdout.write(
  `${JSON.stringify({ url: `http://127.0.0.1:${server.port}`, mcp: `http://127.0.0.1:${mcp.port}/mcp`, secret: secretFile, board, key, moved })}\n`,
);

// Until the test closes stdin (or exits, which closes it).
for await (const _ of process.stdin) {
  // Nothing is read; the loop ends at end of input.
}
await server.stop(true);
await mcp.stop(true);
await host.close();
rmSync(dir, { recursive: true, force: true });
process.exit(0);
