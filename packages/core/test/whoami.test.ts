// `whoami` on a host whose policy lists edges: what it shows, and that a list
// that is broken fails that call and nothing else. Needs the release wasm
// build (see smoke.test.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EdgeCheck, EdgeList } from "../src";
import { BoardHost } from "../src/host";
import { mcpHandler } from "../src/mcp";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

type Json = Record<string, any>;

describe.skipIf(!present)("whoami", () => {
  let dir: string;
  let host: BoardHost;
  let board: string;
  /** What the policy lists now; it may be anything a policy of someone's own returns. */
  let list: (agent: string) => unknown = () => undefined;
  let sent = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-whoami-"));
    const edge: EdgeCheck = () => true;
    edge.list = (agent) => list(agent) as EdgeList | undefined;
    host = await BoardHost.start({
      dir,
      wasm: readFileSync(WASM),
      policy: () => ({ now: () => Date.now(), edge, admit: () => undefined, approve: () => ({ approval: "allow" }), peer: () => true }),
    });
    board = (await host.create()).board;
  });

  afterAll(async () => {
    await host?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** One tool call over MCP: the JSON-RPC answer. */
  async function call(name: string, args: Json): Promise<Json> {
    const handle = mcpHandler({ host, authenticate: () => "alice", onError: () => {} });
    const res = await handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    return (await res.json()) as Json;
  }
  const query = () => host.query(board, `ed25519:${"A".repeat(43)}`, "alice", "whoami");

  test("the policy is asked for the caller's edges, and they come back sorted and once", async () => {
    const asked: string[] = [];
    list = (agent) => {
      asked.push(agent);
      const bob = { action: "send:message", resource: "bob" };
      return { edges: [bob, { action: "send:*", resource: "*" }, bob], complete: true };
    };
    const expected = { edges: [{ action: "send:*", resource: "*" }, { action: "send:message", resource: "bob" }], complete: true };
    expect((await call("whoami", { board })).result.structuredContent).toMatchObject(expected);
    expect(await query()).toMatchObject({ ok: expected });
    expect(asked).toEqual(["alice", "alice"]);
  });

  test("undefined says that the policy cannot list them", async () => {
    list = () => undefined;
    expect((await call("whoami", { board })).result.structuredContent).toMatchObject({ agent: "alice", edges: [], complete: false });
  });

  const bad: [string, () => unknown, string?][] = [
    ["a throw", () => { throw new Error("policy store down"); }, "policy store down"],
    ["a promise", async () => ({ edges: [], complete: true })],
    ["null", () => null],
    ["no complete", () => ({ edges: [] })],
    ["an action that is no edge", () => ({ edges: [{ action: "message", resource: "bob" }], complete: true })],
    ["a kind only the board sends", () => ({ edges: [{ action: "send:card.expire", resource: "@board" }], complete: true })],
  ];
  for (const [what, broken, text = "host sent a malformed edge list"] of bad) {
    test(`${what} fails the call, and only that`, async () => {
      list = broken;
      expect(await call("whoami", { board })).toMatchObject({ error: { code: -32603 } });
      expect(await query()).toEqual({ host_error: text });
      const envelope = { v: 1, board, message_id: `m${++sent}`, recipient: "bob", kind: "message", payload: {} };
      expect((await call("send", { envelope })).result.structuredContent).toMatchObject({ seq: sent, sender: "alice" });
    });
  }
});
