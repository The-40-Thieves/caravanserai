// The check of tool results against the spec's full schemas (src/schemas.ts),
// by itself and in the client that the suite's cases use.

import { expect, test } from "bun:test";
import { mcpAgent } from "../src/driver";
import { checkResult } from "../src/schemas";

const stale = { error: "stale_generation", message: "card A is at generation 8" };

test("a refusal without what its code requires, or with a code that is not in the spec, does not pass", () => {
  checkResult("claim", true, { ...stale, details: { current: 8 } });
  expect(() => checkResult("claim", true, stale)).toThrow("claim: the refusal does not fit");
  expect(() => checkResult("claim", true, { ...stale, details: {} })).toThrow("current");
  expect(() => checkResult("claim", true, { error: "rate_limited", message: "m", details: {} })).toThrow("retry_after_ms");
  expect(() => checkResult("claim", true, { error: "no_such_code", message: "m" })).toThrow();
});

test("an inbox page passes only with whole envelopes", () => {
  const board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
  const envelope = { v: 1, board, message_id: "m1", sender: "alice", recipient: "bob", kind: "message", payload: {} };
  const hash = `sha256:${"0".repeat(64)}`;
  const receipt = {
    v: 1, board, seq: 1, sender: "alice", message_id: "m1", envelope: hash, prev: hash, committed_at: 1,
    key: `ed25519:${"A".repeat(43)}`, sig: "A".repeat(86),
  };
  const page = (e: object) => ({ epoch: board, cursor: 0, items: [{ dseq: 1, envelope: e, receipt }] });
  checkResult("inbox", false, page(envelope));
  expect(() => checkResult("inbox", false, page({ ...envelope, kind: "nonsense" }))).toThrow("inbox: the output does not fit");
  expect(() => checkResult("inbox", false, page({ ...envelope, extra: 1 }))).toThrow();
});

test("a case's client fails a call whose result does not fit, whatever the server advertises", async () => {
  // A server that advertises nothing about its output, and answers every call with one refusal.
  let details: object | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { id, method } = (req.method === "POST" ? await req.json() : {}) as { id?: number; method?: string };
      const results: Record<string, unknown> = {
        initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } },
        "tools/list": { tools: [{ name: "claim", inputSchema: { type: "object" } }] },
        "tools/call": { isError: true, content: [], structuredContent: { ...stale, details } },
      };
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (id === undefined) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id, result: results[method!] });
    },
  });
  const agent = await mcpAgent(new URL(`http://127.0.0.1:${server.port}/mcp`), "token-of-alice");
  try {
    details = { current: 8 };
    expect((await agent.call("claim", {})).out).toEqual({ ...stale, details });
    details = undefined;
    await expect(agent.call("claim", {})).rejects.toThrow("claim: the refusal does not fit");
  } finally {
    await agent.close();
    await server.stop(true);
  }
});
