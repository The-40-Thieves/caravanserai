// The checks of tool calls and results against schemas (src/schemas.ts), by
// themselves and in the client that the suite's cases use.

import { expect, test } from "bun:test";
import { mcpAgent } from "../src/driver";
import { checkResult, inputCheck } from "../src/schemas";

const board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const hash = `sha256:${"0".repeat(64)}`;
const receipt = {
  v: 1, board, seq: 1, sender: "alice", message_id: "m1", envelope: hash, prev: hash, committed_at: 1,
  key: `ed25519:${"A".repeat(43)}`, sig: "A".repeat(86),
};
const stale = { error: "stale_generation", message: "card A is at generation 8" };

test("a refusal without what its code requires, or with a code that is not in the spec, does not pass", () => {
  checkResult("claim", true, { ...stale, details: { current: 8, retry: "changed" } });
  expect(() => checkResult("claim", true, stale)).toThrow("claim: the refusal does not fit");
  expect(() => checkResult("claim", true, { ...stale, details: {} })).toThrow("current");
  expect(() => checkResult("claim", true, { error: "rate_limited", message: "m", details: {} })).toThrow("retry_after_ms");
  expect(() => checkResult("claim", true, { error: "no_such_code", message: "m" })).toThrow();
});

test("a refusal that does not say whether to repeat the call does not pass", () => {
  expect(() => checkResult("claim", true, { ...stale, details: { current: 8 } })).toThrow("claim: the refusal has no details.retry");
  expect(() => checkResult("claim", true, { ...stale, details: { current: 8, retry: "later" } })).toThrow("details.retry");
  expect(() => checkResult("claim", true, { error: "no_edge", message: "m" })).toThrow("details.retry");
});

test("an inbox page passes only with whole envelopes", () => {
  const envelope = { v: 1, board, message_id: "m1", sender: "alice", recipient: "bob", kind: "message", payload: {} };
  const page = (e: object) => ({ epoch: board, cursor: 0, items: [{ dseq: 1, envelope: e, receipt }] });
  checkResult("inbox", false, page(envelope));
  expect(() => checkResult("inbox", false, page({ ...envelope, kind: "nonsense" }))).toThrow("inbox: the output does not fit");
  expect(() => checkResult("inbox", false, page({ ...envelope, extra: 1 }))).toThrow();
});

test("a call that a server took has to fit the inputSchema it advertises", () => {
  const check = inputCheck([{ name: "claim", inputSchema: { type: "object", required: ["board"] } }]);
  check("claim", { board: "b" });
  expect(() => check("claim", {})).toThrow("claim: the tool's inputSchema refuses the call");
  expect(() => check("link", {})).toThrow("link: not in the server's tool list");
});

test("a tool list with a tool twice does not pass", () => {
  const claim = { name: "claim", inputSchema: { type: "object" } };
  expect(() => inputCheck([claim, { name: "link", inputSchema: {} }, { ...claim }])).toThrow("has a tool twice");
});

test("an envelope given as text is not checked, but the rest of the call is", () => {
  const closed = (properties: object, required: string[]) => ({ type: "object", additionalProperties: false, required, properties });
  const check = inputCheck([
    { name: "send", inputSchema: closed({ envelope: { type: "object" } }, ["envelope"]) },
    { name: "claim", inputSchema: closed({ board: { type: "string" } }, ["board"]) },
  ]);
  check("send", { envelope: "{}" });
  expect(() => check("send", { envelope: "{}", extra: 1 })).toThrow("send: the tool's inputSchema refuses the call");
  expect(() => check("claim", { board: "b", envelope: "{}" })).toThrow("claim: the tool's inputSchema refuses the call");
  expect(() => check("claim", { envelope: "{}" })).toThrow("claim: the tool's inputSchema refuses the call");
  expect(() => check("link", { envelope: "{}" })).toThrow("link: not in the server's tool list");
});

test("a case's client fails a call whose result or arguments do not fit, whatever the server says of its output", async () => {
  // A server that says nothing about its output, and gives every call the same answer.
  let answer: object = {};
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { id, method } = (req.method === "POST" ? await req.json() : {}) as { id?: number; method?: string };
      const results: Record<string, unknown> = {
        initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } },
        "tools/list": { tools: [{ name: "claim", inputSchema: { type: "object", required: ["board"] } }] },
        "tools/call": { content: [], ...answer },
      };
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (id === undefined) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id, result: results[method!] });
    },
  });
  const agent = await mcpAgent(new URL(`http://127.0.0.1:${server.port}/mcp`), "token-of-alice");
  try {
    const refusal = { ...stale, details: { current: 8, retry: "changed" } };
    answer = { isError: true, structuredContent: refusal };
    expect((await agent.call("claim", {})).out).toEqual(refusal);
    answer = { isError: true, structuredContent: stale };
    await expect(agent.call("claim", {})).rejects.toThrow("claim: the refusal does not fit");
    answer = { structuredContent: receipt };
    expect((await agent.call("claim", { board })).out).toEqual(receipt);
    await expect(agent.call("claim", {})).rejects.toThrow("inputSchema refuses the call");
  } finally {
    await agent.close();
    await server.stop(true);
  }
});
