// One signed-in agent of the live run (src/live/agent.ts) against MCP servers
// that are broken or mean harm. What the guard of the network does by itself
// is in net.test.ts.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, HttpRefusal, retryClass, Seen } from "../../src/live/agent";
import { Net, type NetLimits } from "../../src/live/net";
import { Failed, NotChecked } from "../../src/live/outcome";
import { runLive } from "../../src/live/run";

// The usual 5 s are too few on a busy machine.
setDefaultTimeout(60_000);

type Rpc = { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };

const servers: Server[] = [];
const agents: Agent[] = [];
const nets: Net[] = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  for (const net of nets.splice(0)) net.close();
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const TOKEN = "tok-of-the-lead";
const whoami = { agent: "cv-lead", board: BOARD, inbox: { cursor: 0, waiting: 0 }, edges: [], complete: true };
const limited = (ms: unknown, more: object = {}) => ({ isError: true, structuredContent: { error: "rate_limited", message: "wait", details: { retry_after_ms: ms, retry: "same", ...more } } });

/** An MCP server that answers a tool call or a list with what `answer` returns, or with what that wrote itself. Without `ends` it never answers the end of a session. */
async function mcp(answer: (rpc: Rpc, req: IncomingMessage, res: ServerResponse) => object | undefined, session?: string, ends = true) {
  const got: { rpc: Rpc; text: string; headers: IncomingMessage["headers"]; method: string }[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      const rpc = (text === "" ? {} : JSON.parse(text)) as Rpc;
      got.push({ rpc, text, headers: req.headers, method: req.method! });
      if (session !== undefined) res.setHeader("mcp-session-id", session);
      if (req.method === "DELETE" && !ends) return;
      if (rpc.id === undefined) return void res.writeHead(202).end();
      const result = rpc.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } : answer(rpc, req, res);
      if (result !== undefined) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), got };
}

async function connect(url: URL, limits: Partial<NetLimits> = {}) {
  const net = new Net([url.origin], limits);
  nets.push(net);
  const seen = new Seen();
  const agent = new Agent("lead", net, url, TOKEN, seen);
  agents.push(agent);
  await agent.connect();
  return { net, agent, seen };
}

const error = (p: Promise<unknown>): Promise<unknown> => p.then((r) => Promise.reject(new Error(`it ended well: ${JSON.stringify(r)}`)), (e) => e);
const tool = (name: string, properties: object = {}) => ({ name, inputSchema: { type: "object", properties } });

test("a tool list with a catastrophic pattern does not slow the run", async () => {
  const evil = { type: "object", properties: { agent: { type: "string", pattern: "^(([a-z])+.)+[A-Z]([a-z])+$" } } };
  const answer = { ...whoami, agent: "a".repeat(60) };
  const { url } = await mcp((rpc) => (rpc.method === "tools/list" ? { tools: [{ ...tool("whoami"), outputSchema: evil }, tool("inbox", { wait_ms: {} })] } : { content: [], structuredContent: answer }));
  const { agent } = await connect(url);
  const start = performance.now();
  expect(await agent.takes("inbox", "wait_ms")).toBe(true);
  expect(await agent.takes("inbox", "seen")).toBe(false);
  expect((await agent.call("whoami", { board: BOARD })).out).toEqual(answer);
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("a long tool list is read page by page, but not without end", async () => {
  // The fourth page has the inbox, among more tools than the spec has.
  const pages = [...Array.from({ length: 3 }, (_, i) => Array.from({ length: 100 }, (_, j) => tool(`t${i}-${j}`))), [tool("inbox", { wait_ms: {} })]];
  const { url, got } = await mcp(({ params }) => {
    const n = Number((params as { cursor?: string } | undefined)?.cursor ?? 0);
    return { tools: pages[n] ?? [], nextCursor: String(n + 1) };
  });
  const { agent } = await connect(url);
  expect(await agent.takes("inbox", "wait_ms")).toBe(true);
  expect(await agent.takes("inbox", "seen")).toBe(false);
  const e = await error(agent.takes("whoami", "agent"));
  expect(e).toBeInstanceOf(NotChecked);
  expect(e).toMatchObject({ kind: "not_reached", message: "whoami is not on the first 10 pages of the tool list" });
  expect(got.filter((g) => g.rpc.method === "tools/list")).toHaveLength(10);
});

test("an answer that does not fit the spec fails the call, and so does one that is no tool result", async () => {
  let answer: object = {};
  const { url } = await mcp(() => answer);
  const { agent } = await connect(url);
  for (const wrong of [{ content: [], structuredContent: { ...whoami, more: 1 } }, { content: [] }, { content: [], isError: true, structuredContent: { error: "no_such_code", message: "m" } }, { content: "x" }]) {
    answer = wrong;
    const e = await error(agent.call("whoami", { board: BOARD }));
    expect(e).toBeInstanceOf(Failed);
    expect(String(e)).toContain("whoami");
  }
});

test("a page with more than its limit fails", async () => {
  const cards = Array.from({ length: 3 }, (_, i) => ({ id: `c${i}`, generation: 1, title: "t", owner: "cv-lead" }));
  const { url } = await mcp(() => ({ content: [], structuredContent: { cards } }));
  const { agent } = await connect(url);
  expect((await agent.call("ready", { board: BOARD, limit: 3 })).out.cards).toHaveLength(3);
  const e = await error(agent.call("ready", { board: BOARD, limit: 2 }));
  expect(e).toBeInstanceOf(Failed);
  expect(String(e)).toContain("ready with a limit of 2 gave 3");
});

test("an HTTP refusal of the token or of a proxy is trouble, and any other is a failure", async () => {
  let status = 200;
  const { url } = await mcp((_rpc, _req, res) => void res.writeHead(status).end("no"));
  const { agent } = await connect(url);
  for (const [code, kind] of [[401, NotChecked], [429, NotChecked], [502, NotChecked], [503, NotChecked], [400, Failed], [500, Failed]] as const) {
    status = code;
    const e = await error(agent.call("whoami", { board: BOARD }));
    expect(e).toBeInstanceOf(kind);
    expect(String(e)).toContain(`HTTP ${code}`);
  }
});

test("a server that refuses the token at once says so with its status", async () => {
  const server = createServer((_req, res) => void res.writeHead(401).end('{"error":"unauthenticated"}'));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const e = await error(connect(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)));
  expect(e).toBeInstanceOf(HttpRefusal);
  expect(e).toMatchObject({ status: 401 });
});

test("a limit is waited out with the same bytes, but not for ever", async () => {
  let left = 2;
  let after: unknown = 30;
  const { url, got } = await mcp(() => (left-- > 0 ? limited(after) : { content: [], structuredContent: whoami }));
  const { agent, seen } = await connect(url, { limitMs: 500, pauseMs: 100 });
  expect((await agent.call("whoami", { board: BOARD })).error).toBe(false);
  const calls = got.filter((g) => g.rpc.method === "tools/call").map((g) => JSON.stringify(g.rpc.params));
  expect(calls).toHaveLength(3);
  expect(new Set(calls).size).toBe(1);
  // The refusals are kept: how each says to repeat it is checked too.
  expect(seen.refusals).toEqual([1, 2].map(() => ({ tool: "whoami", error: "rate_limited", retry: "same", wanted: "same" })));
  left = Infinity;
  for (after of [3_600_000, -5, "soon"]) {
    agent.pace.left = 500;
    const e = await error(agent.call("whoami", { board: BOARD }));
    expect(e).toMatchObject({ kind: "not_reached", message: "the server kept answering rate_limited" });
  }
});

test("of a long refusal only what the checks need is kept", async () => {
  const text = "x".repeat(100_000);
  let retry = "no";
  const { url } = await mcp(() => ({ isError: true, structuredContent: { error: "unknown_card", message: text, details: { retry, text } } }));
  const { agent, seen } = await connect(url);
  for (retry of ["no", text]) await agent.call("whoami", { board: BOARD });
  expect(JSON.stringify(seen).length).toBeLessThan(1_000);
  expect(seen.refusals.map((r) => r.retry)).toEqual(["no", "a text of 100000 characters"]);
});

test("a limit that waiting does not lift is an answer, and so is one that the check asks for", async () => {
  let answer = limited(30, { limit: "lease_ms" });
  const { url } = await mcp(() => answer);
  const { agent } = await connect(url);
  expect((await agent.call("whoami", { board: BOARD })).out.error).toBe("rate_limited");
  answer = limited(30, { limit: "heartbeat" });
  expect((await agent.call("whoami", { board: BOARD }, { waits: false })).out.error).toBe("rate_limited");
});

test("a server with sessions gets them on raw calls too", async () => {
  const { url, got } = await mcp(() => ({ content: [], structuredContent: whoami }), "session-1");
  const { agent } = await connect(url);
  expect(await agent.raw("whoami", `{"board": "${BOARD}", "n": -0}`)).toMatchObject({ status: 200, call: { error: false, out: { agent: "cv-lead" } } });
  const raw = got.at(-1)!;
  // The bytes are those that were given.
  expect(raw.text).toContain(`"arguments":{"board": "${BOARD}", "n": -0}`);
  expect(raw.headers).toMatchObject({ "mcp-session-id": "session-1", "mcp-protocol-version": "2025-11-25", authorization: `Bearer ${TOKEN}` });
  // And its session is ended.
  await agent.close();
  expect(got.at(-1)).toMatchObject({ method: "DELETE", headers: { "mcp-session-id": "session-1" } });
});

test("the sessions of a run end together, also when the server does not answer that", async () => {
  const roles = ["lead", "worker", "reviewer", "outsider"] as const;
  const { url, got } = await mcp((_rpc, req) => ({ content: [], structuredContent: { ...whoami, agent: `cv-${req.headers.authorization!.replace("Bearer token-of-", "")}` } }), "session-1", false);
  const [lead, worker, reviewer, outsider] = roles.map((role) => `token-of-${role}`) as [string, string, string, string];
  const start = performance.now();
  const report = await runLive({ url, board: BOARD, key: "a".repeat(43), tokens: { lead, worker, reviewer, outsider }, homeUrl: new URL("/", url), limits: { callMs: 1_500 } });
  // It has no edge at all, so the run ends there.
  expect(report.run.ended).toContain("whoami does not list the edges that the test board needs");
  expect(got.filter(({ method }) => method === "DELETE")).toHaveLength(4);
  // One after the other they would take four times as long as a call may.
  expect(performance.now() - start).toBeLessThan(4_500);
});

test("a raw call shows an error of the protocol and of HTTP, which a check may want", async () => {
  const { url } = await mcp((rpc, _req, res) => {
    if (rpc.params?.name === "http") return void res.writeHead(400).end("bad");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "bad params" } }));
    return undefined;
  });
  const { agent } = await connect(url);
  expect(await agent.raw("http", "{}")).toEqual({ status: 400, message: "bad" });
  expect(await agent.raw("send", "{}")).toEqual({ status: 200, message: "bad params" });
  const e = await error(agent.call("send", {}));
  expect(e).toBeInstanceOf(Failed);
  expect(String(e)).toContain("bad params");
});

test("the class of a refusal is that of the table in the spec, its exceptions included", () => {
  expect(retryClass({ error: "rate_limited", details: { retry_after_ms: 1 } })).toBe("same");
  expect(retryClass({ error: "rate_limited", details: { limit: "stored_bytes" } })).toBe("no");
  expect(retryClass({ error: "illegal_transition", details: { from: "completed", to: "failed" } })).toBe("no");
  expect(retryClass({ error: "illegal_transition", details: { from: "working", to: "rejected" } })).toBe("changed");
  expect(retryClass({ error: "toString" })).toBeUndefined();
});
