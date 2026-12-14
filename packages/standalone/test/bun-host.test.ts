// A Bun host on nothing but the standalone defaults: a config file of edges
// and denied kinds, a static token list, MCP over HTTP. Needs the release
// wasm build.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardHost } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { authenticate, hashToken, loadConfig, staticTokens, standalonePolicy } from "../src";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

// What a solo deployment keeps on disk: the policy file and a token list
// holding hashes only.
const CONFIG = JSON.stringify({
  edges: [
    { subject: "alice", action: "send:message", resource: "bob" },
    { subject: "alice", action: "send:assign", resource: "bob" },
  ],
  approval: { deny: ["progress"] },
});

describe.skipIf(!present)("Bun host on the standalone defaults", () => {
  let dir: string;
  let host: BoardHost;
  let server: ReturnType<typeof Bun.serve>;
  let board: string;
  let url: URL;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-standalone-"));
    const config = loadConfig(CONFIG);
    host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: () => standalonePolicy(config) });
    board = (await host.create()).board;
    const tokens = staticTokens([
      { agent: "alice", sha256: await hashToken("secret-alice") },
      { agent: "bob", sha256: await hashToken("secret-bob") },
    ]);
    server = Bun.serve({ port: 0, fetch: mcpHandler({ host, authenticate: authenticate(tokens) }) });
    url = new URL(`http://localhost:${server.port}/mcp`);
  });

  afterAll(async () => {
    server?.stop(true);
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function as(token: string) {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return {
      async send(envelope: Record<string, unknown>) {
        const r = await c.callTool({ name: "send", arguments: { envelope: { v: 1, board, ...envelope } } });
        return { error: r.isError === true, out: r.structuredContent as Record<string, unknown> };
      },
      close: () => c.close(),
    };
  }

  test("tokens, edges, implied edges and the approval gate, end to end", async () => {
    const alice = await as("secret-alice");
    const bob = await as("secret-bob");
    expect(await alice.send({ message_id: "m1", recipient: "bob", kind: "message", payload: {} })).toMatchObject({ error: false });
    // No row for bob to alice.
    expect(await bob.send({ message_id: "m1", recipient: "alice", kind: "message", payload: {} })).toMatchObject({
      error: true,
      out: { error: "no_edge" },
    });
    const assigned = await alice.send({ message_id: "a1", recipient: "bob", kind: "assign", payload: {} });
    expect(assigned.error).toBe(false);
    // The assign row implies progress and result back; progress is denied by the gate.
    const reply = { recipient: "alice", reply_to: "a1" };
    expect(await bob.send({ message_id: "p1", kind: "progress", ...reply, payload: { pct: 50 } })).toMatchObject({ error: true, out: { error: "approval_denied" } });
    expect(await bob.send({ message_id: "r1", kind: "result", ...reply, payload: { status: "completed" } })).toMatchObject({ error: false });
    await alice.close();
    await bob.close();
  });

  test("an unknown token is refused with 401", async () => {
    await expect(as("secret-mallory")).rejects.toMatchObject({ code: 401 });
  });
});
