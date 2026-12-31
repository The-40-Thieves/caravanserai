// The MCP tool surface: the eleven tools over Streamable HTTP on a real
// BoardHost, driven by the SDK's own client (which also checks every result
// against the tool's outputSchema). Each result is checked against the spec's
// full schemas too. Needs the release wasm build.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { checkResult } from "@caravanserai/conformance/schemas";
import { canonicalize, type Value } from "@caravanserai/jcs";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardHost } from "../src/host";
import envelopeSchema from "../../../spec/schemas/envelope.schema.json";
import errorSchema from "../../../spec/schemas/error.schema.json";
import retries from "../../../spec/error-retry.json";
import text from "../../../spec/tool-text.json";
import { mcpHandler } from "../src/mcp";
import { callTool, onlyBoards, serverInstructions, TOOL_DEFINITIONS, TOOL_NAMES, type ToolHost } from "../src/tools";

const WASM = new URL(
  "../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm",
  import.meta.url,
);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const TOKENS: Record<string, string> = { "tok-alice": "alice", "tok-bob": "bob", "tok-board": "@board" };
const ACTIONS = ["card.create", "card.claim", "card.heartbeat", "card.transition", "card.link"];
const EDGES = new Set(
  [
    ["alice", "bob", "message"],
    ...["alice", "bob"].flatMap((a) => ACTIONS.map((k) => [a, "@board", k])),
  ].map((e) => e.join("\u0000")),
);

type Structured = Record<string, any>;

/** Whether a value fits an advertised schema, as the SDK's client checks it. */
function fits(schema: Structured): (value: unknown) => boolean {
  const check = new AjvJsonSchemaValidator().getValidator(schema);
  return (value) => check(value).valid;
}

describe.skipIf(!present)("MCP tools over HTTP", () => {
  let dir: string;
  let host: BoardHost;
  let server: ReturnType<typeof Bun.serve>;
  let board: string;
  let url: URL;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-mcp-"));
    host = await BoardHost.start({
      dir,
      wasm: readFileSync(WASM),
      policy: () => ({
        now: () => Date.now(),
        edge: (s, r, a) => EDGES.has([s, r, a].join("\u0000")),
        admit: () => undefined,
        approve: () => ({ approval: "allow" }),
      }),
    });
    board = (await host.create()).board;
    const handle = mcpHandler({ host, authenticate: (t) => TOKENS[t] });
    server = Bun.serve({ port: 0, fetch: handle });
    url = new URL(`http://localhost:${server.port}/mcp`);
  });

  afterAll(async () => {
    server?.stop(true);
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function client(token: string) {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    // Listing first makes the client check every result against its outputSchema.
    await c.listTools();
    return {
      async call(name: string, args: Record<string, unknown>) {
        const r = await c.callTool({ name, arguments: args });
        checkResult(name, r.isError === true, r.structuredContent);
        return { error: r.isError === true, out: r.structuredContent as Structured, text: r.content };
      },
      close: () => c.close(),
    };
  }

  test("lists exactly the eleven tools, each schema standing alone", async () => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: "Bearer tok-alice" } } }));
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    for (const t of tools) {
      expect(JSON.stringify(t.inputSchema)).not.toContain("$ref");
      expect(JSON.stringify(t.outputSchema)).not.toContain("$ref");
      expect(t.inputSchema.type).toBe("object");
      // Only these five change nothing; a client may run them without asking.
      expect(t.annotations?.readOnlyHint).toBe(["inbox", "ready", "get_card", "list_cards", "whoami"].includes(t.name));
    }
    await c.close();
  });

  test("the instructions name the agent, and the board of a one-board endpoint", async () => {
    const connect = async (handle: (req: Request) => Promise<Response>) => {
      const c = new Client({ name: "test", version: "1" });
      const fetch = (input: string | URL, init?: RequestInit) => handle(new Request(String(input), init));
      await c.connect(new StreamableHTTPClientTransport(url, { fetch, requestInit: { headers: { Authorization: "Bearer tok-alice" } } }));
      const instructions = c.getInstructions();
      await c.close();
      return instructions;
    };
    expect(await connect(mcpHandler({ host, authenticate: (t) => TOKENS[t] }))).toBe(serverInstructions("alice"));
    expect(await connect(mcpHandler({ host, board, authenticate: (t) => TOKENS[t] }))).toBe(serverInstructions("alice", board));
    // A token good for one board makes any endpoint a one-board endpoint; one good for two does not.
    const bound = (boards: string[]) => mcpHandler({ host, authenticate: (t) => ({ agent: TOKENS[t]!, boards }) });
    expect(await connect(bound([board]))).toBe(serverInstructions("alice", board));
    expect(await connect(bound([board, "01ARZ3NDEKTSV4RRFFQ69G5FAV"]))).toBe(serverInstructions("alice"));
  });

  test("each handler announces its own server name, after the token check", async () => {
    const authenticate = (t: string) => TOKENS[t];
    const announced = async (handle: (req: Request) => Promise<Response>) => {
      const c = new Client({ name: "test", version: "1" });
      const fetch = (input: string | URL, init?: RequestInit) => handle(new Request(String(input), init));
      await c.connect(new StreamableHTTPClientTransport(url, { fetch, requestInit: { headers: { Authorization: "Bearer tok-alice" } } }));
      const server = c.getServerVersion();
      await c.close();
      return server;
    };
    const other = (await host.create()).board;
    const release = mcpHandler({ host, board, name: "release-board", authenticate });
    expect(await announced(release)).toEqual({ name: "release-board", version: "1" });
    expect(await announced(mcpHandler({ host, board: other, name: "docs-board", authenticate }))).toEqual({ name: "docs-board", version: "1" });
    expect(await announced(mcpHandler({ host, board, authenticate }))).toEqual({ name: "caravanserai", version: "1" });
    const refused = await release(new Request(url.href, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
    expect(refused.status).toBe(401);
    expect(await refused.text()).not.toContain("release-board");
  });

  test("send, inbox and ack: a message end to end", async () => {
    const alice = await client("tok-alice");
    const bob = await client("tok-bob");
    const env = { v: 1, board, message_id: "m1", recipient: "bob", kind: "message", payload: { text: "hi" } };
    const sent = await alice.call("send", { envelope: env });
    expect(sent.error).toBe(false);
    expect(sent.out).toMatchObject({ board, seq: expect.any(Number) });
    // The same envelope again is the same receipt.
    expect((await alice.call("send", { envelope: env })).out).toEqual(sent.out);

    const inbox = await bob.call("inbox", { board });
    expect(inbox.out.items).toHaveLength(1);
    expect(inbox.out.items[0].envelope).toMatchObject({ sender: "alice", payload: { text: "hi" } });
    // Text content mirrors structuredContent for clients that ignore the latter.
    expect(JSON.parse((inbox.text as { text: string }[])[0]!.text)).toEqual(inbox.out);

    const acked = await bob.call("ack", { board, epoch: inbox.out.epoch, through: inbox.out.items[0].dseq });
    expect(acked.out).toEqual({ epoch: inbox.out.epoch, cursor: inbox.out.items[0].dseq });
    expect((await bob.call("inbox", { board })).out.items).toHaveLength(0);
    await alice.close();
    await bob.close();
  });

  test("the sender is the token's agent, never the envelope's claim", async () => {
    const alice = await client("tok-alice");
    const env = { v: 1, board, message_id: "spoof", sender: "bob", recipient: "bob", kind: "message", payload: {} };
    const r = await alice.call("send", { envelope: env });
    expect(r).toMatchObject({ error: true, out: { error: "sender_mismatch" } });
    expect(r.out).not.toHaveProperty("status");
    await alice.close();
  });

  test("card tools: ready, claim, heartbeat, link, transition, with replays and refusals", async () => {
    const alice = await client("tok-alice");
    const bob = await client("tok-bob");
    const create = (id: string) =>
      alice.call("send", {
        envelope: { v: 1, board, message_id: `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id } },
      });
    expect((await create("A")).error).toBe(false);
    expect((await create("B")).error).toBe(false);

    // link: owner alice makes A wait on B.
    const linked = await alice.call("link", { board, message_id: "l1", card_id: "A", generation: 1, prerequisite: "B" });
    expect(linked.error).toBe(false);
    expect(linked.out.card).toMatchObject({ id: "A", generation: 2 });

    // Only B is ready now.
    const ready = await bob.call("ready", { board });
    expect(ready.out.cards.map((c: Structured) => c.id)).toEqual(["B"]);
    // get_card: bob may read the card he may claim, and not the one that waits.
    const card = await bob.call("get_card", { board, card_id: "B" });
    expect(card).toMatchObject({ error: false, out: { id: "B", state: "submitted", generation: 1, lease_epoch: 0, owner: "alice", prerequisites: [] } });
    expect(await bob.call("get_card", { board, card_id: "A" })).toMatchObject({ error: true, out: { error: "unknown_card", details: { card: "A" } } });
    expect((await alice.call("get_card", { board, card_id: "A" })).out.prerequisites).toEqual([{ card: "B", on_failure: "block" }]);
    expect(await bob.call("claim", { board, message_id: "k0", card_id: "A", generation: 2 })).toMatchObject({
      error: true,
      out: { error: "not_ready" },
    });

    const claim = await bob.call("claim", { board, message_id: "k1", card_id: "B", generation: 1, lease_ms: 60_000 });
    expect(claim.out.card).toMatchObject({ id: "B", lease_epoch: 1 });
    // A retried claim is the same envelope: the same receipt, not a second claim.
    expect((await bob.call("claim", { board, message_id: "k1", card_id: "B", generation: 1, lease_ms: 60_000 })).out).toEqual(claim.out);
    // Same message_id, different bytes: conflict.
    expect(await bob.call("claim", { board, message_id: "k1", card_id: "B", generation: 1 })).toMatchObject({
      error: true,
      out: { error: "conflict" },
    });

    expect((await bob.call("heartbeat", { board, message_id: "h1", card_id: "B", lease_epoch: 1 })).error).toBe(false);
    expect(await bob.call("heartbeat", { board, message_id: "h2", card_id: "B", lease_epoch: 0 })).toMatchObject({
      error: true,
      out: { error: "stale_lease", details: { current: 1 } },
    });

    const generation = claim.out.card.generation;
    expect(
      await bob.call("transition", { board, message_id: "t0", card_id: "B", generation: generation - 1, lease_epoch: 1, to: "completed" }),
    ).toMatchObject({ error: true, out: { error: "stale_generation" } });
    const done = await bob.call("transition", { board, message_id: "t1", card_id: "B", generation, lease_epoch: 1, to: "completed" });
    expect(done.error).toBe(false);
    // B completed, so A is ready.
    expect((await bob.call("ready", { board })).out.cards.map((c: Structured) => c.id)).toEqual(["A"]);
    await alice.close();
    await bob.close();
  });

  test("whoami: the agent, its inbox position, and that this policy cannot list its edges", async () => {
    const bob = await client("tok-bob");
    const who = await bob.call("whoami", { board });
    expect(who).toMatchObject({ error: false, out: { agent: "bob", board, edges: [], complete: false } });
    expect(who.out.inbox.cursor).toBeGreaterThanOrEqual(0);
    // No argument names another agent.
    expect(await bob.call("whoami", { board, agent: "alice" })).toMatchObject({ error: true, out: { error: "bad_request", details: { path: "agent" } } });
    await bob.close();
  });

  test("list_cards: an agent's cards by role and state, in pages", async () => {
    const [alice, bob] = [await client("tok-alice"), await client("tok-bob")];
    const own = (await alice.call("list_cards", { board, role: "owner", state: "submitted", limit: 1 })).out;
    expect(own.cards).toEqual([{ id: expect.any(String), state: "submitted", generation: expect.any(Number), title: expect.any(String), owner: "alice" }]);
    const all: string[] = [];
    for (let after: string | undefined, more = true; more; ) {
      const { out } = await alice.call("list_cards", { board, limit: 1, ...(after && { after }) });
      all.push(...out.cards.map((c: Structured) => c.id));
      after = out.next;
      more = after !== undefined;
    }
    expect(all).toEqual([...new Set(all)].sort());
    expect(all).toContain("A");
    // Nothing in the query replaces the agent or the operation.
    const listed = await host.listCards(board, "bob", { agent: "alice", op: "ready" } as never);
    expect(listed).toEqual({ ok: (await bob.call("list_cards", { board })).out });
    expect(listed).not.toEqual({ ok: (await alice.call("list_cards", { board })).out });
    await alice.close();
    await bob.close();
  });

  test("bad inputs: bad_request for calls that never become an envelope, bad_envelope for ones that do", async () => {
    const alice = await client("tok-alice");
    expect(await alice.call("inbox", { board, limit: 0 })).toMatchObject({ error: true, out: { error: "bad_request", details: { path: "limit" } } });
    for (const args of [{ board }, { board, card_id: 7 }, { board, card_id: "" }, { board, card_id: "a b" }, { board, card_id: "x".repeat(129) }, { board, card_id: "T1\n" }]) {
      expect(await alice.call("get_card", args)).toMatchObject({ error: true, out: { error: "bad_request", details: { path: "card_id" } } });
    }
    expect(await alice.call("inbox", { board, cursor: 3 })).toMatchObject({ error: true, out: { error: "bad_request", details: { path: "cursor" } } });
    expect(await alice.call("claim", { board, card_id: "A", generation: 1 })).toMatchObject({
      error: true,
      out: { error: "bad_request", details: { path: "message_id" } },
    });
    expect(await alice.call("ack", { board, epoch: "x", through: -1 })).toMatchObject({ error: true, out: { error: "bad_request", details: { path: "through" } } });
    // A built envelope with a bad card id is the core's call, with the envelope path.
    expect(await alice.call("claim", { board, message_id: "bad", card_id: "has space", generation: 1 })).toMatchObject({
      error: true,
      out: { error: "bad_envelope" },
    });
    expect(await alice.call("inbox", { board: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E" })).toMatchObject({ error: true, out: { error: "wrong_board" } });
    await alice.close();
  });

  test("no token, a refused token, or a token for a non-agent: 401 before any MCP message", async () => {
    const post = (auth?: string) =>
      fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(auth ? { authorization: auth } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    for (const auth of [undefined, "Bearer nope", "Bearer tok-board", "Basic tok-alice"]) {
      const res = await post(auth);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      expect(await res.json()).toMatchObject({ error: "unauthenticated" });
    }
  });

});

// Needs no wasm: the token check runs before any tool does.
describe("MCP handler", () => {
  test("with `resource`, a 401 names its metadata, and nothing else does", async () => {
    const board = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const home = "https://new.test/boards/01ARZ3NDEKTSV4RRFFQ69G5FAV";
    // The request comes to another hostname than the public one, as behind a proxy.
    const ask = async (resource: string | undefined, token?: string, moved?: string) => {
      const res = await mcpHandler({
        host: { moved: async () => moved } as unknown as ToolHost,
        board,
        ...(resource !== undefined && { resource }),
        authenticate: (t) => {
          if (t === "throws") throw new Error("jwks down");
          return undefined;
        },
        onError: () => {},
      })(new Request("http://127.0.0.1:8787/mcp", { method: "POST", headers: token === undefined ? {} : { authorization: `Bearer ${token}` } }));
      return [res.status, res.headers.get("www-authenticate")];
    };
    const named = `Bearer realm="caravanserai", resource_metadata="https://a.test/.well-known/oauth-protected-resource/boards/${board}/mcp"`;
    const resource = `https://a.test/boards/${board}/mcp`;
    expect([await ask(resource), await ask(resource, "nope")]).toEqual([[401, named], [401, named]]);
    expect([await ask(undefined), await ask(undefined, "nope")]).toEqual([[401, 'Bearer realm="caravanserai"'], [401, 'Bearer realm="caravanserai"']]);
    expect(await ask(resource, "throws")).toEqual([503, null]);
    expect(await ask(resource, "nope", home)).toEqual([409, null]);
  });

  test("a `resource` that is no address throws when the handler is made", () => {
    for (const resource of ["", "/boards/x/mcp", "http://a.test/mcp", "https://a.test/mcp?x=1", "https://a.test/mcp#x", "https://A.test/mcp", "https://a.test:443/mcp"]) {
      expect(() => mcpHandler({ host: {} as ToolHost, resource, authenticate: () => undefined })).toThrow(TypeError);
    }
  });

  test("a token check that throws fails closed with 503, not 401, even if reporting throws", async () => {
    const errors: unknown[] = [];
    const handle = mcpHandler({
      host: {} as ToolHost,
      authenticate: () => Promise.reject(new Error("jwks down")),
      onError: (e) => {
        errors.push(e);
        throw new Error("reporter broken");
      },
    });
    const res = await handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer tok-alice" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(await res.json()).toMatchObject({ error: "unavailable" });
    expect(errors).toHaveLength(1);
  });

  test("a host failure reaches the client as a fixed message, and onError in full", async () => {
    const errors: unknown[] = [];
    const fail = async () => ({ host_error: "disk full at /srv/boards/x.sqlite" });
    const handle = mcpHandler({
      host: { send: fail, inbox: fail, ack: fail, ready: fail, getCard: fail, listCards: fail, whoami: fail },
      authenticate: () => "alice",
      onError: (e, during) => errors.push([String(e), during]),
    });
    const res = await handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inbox", arguments: { board: "01ARZ3NDEKTSV4RRFFQ69G5FAV" } } }),
      }),
    );
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "the board is unavailable" } });
    expect(errors).toEqual([[expect.stringContaining("disk full at /srv/boards/x.sqlite"), "call"]]);
  });
});

// Needs no wasm either: `tools/list` asks the host for nothing.
describe("the Origin check", () => {
  const LIST = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  /** A `tools/list` with a good token, unless `headers` says otherwise. */
  const from = (origin: string | undefined, headers: Record<string, string> = { authorization: "Bearer t" }) =>
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, ...(origin !== undefined && { origin }) },
      body: LIST,
    });
  const handler = (allowedOriginHostnames?: readonly string[]) =>
    mcpHandler({ host: {} as ToolHost, authenticate: () => "alice", ...(allowedOriginHostnames && { allowedOriginHostnames }) });
  const refusal = (message: string) => ({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

  test("by default only a page of this machine passes, on any port, and so does a request without an Origin", async () => {
    const handle = handler();
    for (const origin of [undefined, "", "http://localhost", "http://localhost:3000", "https://127.0.0.1:1", "http://[::1]:9", "HTTP://LOCALHOST:3000"]) {
      const res = await handle(from(origin));
      expect([origin, res.status]).toEqual([origin, 200]);
      expect(await res.json()).toMatchObject({ id: 1, result: { tools: expect.any(Array) } });
    }
    for (const [origin, message] of [
      ["https://app.example", "Invalid Origin: app.example"],
      ["https://app.example:8443", "Invalid Origin: app.example"],
      ["https://localhost.evil.example", "Invalid Origin: localhost.evil.example"],
      ["http://evil.example#localhost", "Invalid Origin: evil.example"],
      ["moz-extension://4e1c0f5a", "Invalid Origin: 4e1c0f5a"],
      ["null", "Invalid Origin header: null"],
      ["file://", "Invalid Origin header: file://"],
      ["localhost", "Invalid Origin header: localhost"],
    ] as const) {
      const res = await handle(from(origin));
      expect([origin, res.status]).toEqual([origin, 403]);
      expect(await res.json()).toEqual(refusal(message));
    }
  });

  test("a list replaces the default, and an empty one refuses every Origin", async () => {
    const status = async (list: readonly string[], origin: string | undefined) => (await handler(list)(from(origin))).status;
    expect(await status(["boards.example.com"], "https://boards.example.com")).toBe(200);
    expect(await status(["boards.example.com"], "https://boards.example.com:8443")).toBe(200);
    expect(await status(["boards.example.com"], "http://localhost:3000")).toBe(403);
    expect(await status(["boards.example.com"], undefined)).toBe(200);
    expect(await status([], "http://localhost:3000")).toBe(403);
    expect(await status([], undefined)).toBe(200);
    // Every extension of a browser, whose IDs differ on every install; never every website.
    expect(await status(["moz-extension://*"], "moz-extension://4e1c0f5a")).toBe(200);
    expect(await status(["moz-extension://*"], "chrome-extension://4e1c0f5a")).toBe(403);
    expect(await status(["https://*"], "https://app.example")).toBe(403);
    // No list lets in an Origin without a hostname.
    for (const origin of ["null", "file://"]) {
      for (const entry of ["null", "null://*", "file://", "file://*", "*", ""]) expect([origin, entry, await status([entry], origin)]).toEqual([origin, entry, 403]);
    }
  });

  test("the check lets a page of this machine through, but the handler answers no preflight", async () => {
    const headers = { origin: "http://localhost:3000", "access-control-request-method": "POST" };
    const preflight = await handler()(new Request("http://localhost:8787/mcp", { method: "OPTIONS", headers }));
    expect(preflight.status).toBe(401);
    const call = await handler()(from("http://localhost:3000"));
    expect(call.status).toBe(200);
    for (const res of [preflight, call]) expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("a refused request goes no further: no body, no token check, no board", async () => {
    const asked: string[] = [];
    const handle = mcpHandler({
      host: { moved: () => (asked.push("moved"), "https://new.example/boards/x") } as unknown as ToolHost,
      board: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      authenticate: () => (asked.push("authenticate"), "alice"),
    });
    for (const headers of [{ authorization: "Bearer t" }, {}] as Record<string, string>[]) {
      const req = from("https://app.example", headers);
      const res = await handle(req);
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(req.bodyUsed).toBe(false);
    }
    expect(asked).toEqual([]);
    // The same board says that it moved to a request that passes.
    expect((await handle(from(undefined))).status).toBe(409);
    expect(asked).toEqual(["moved"]);
  });
});

describe("tool layer", () => {
  function recorder() {
    const sent: unknown[] = [];
    const host: ToolHost = {
      async send(_agent, envelope) {
        sent.push(envelope);
        return { ok: { receipt: JSON.stringify({ seq: 1 }) } };
      },
      inbox: async () => ({ ok: {} }),
      ack: async () => ({ ok: {} }),
      ready: async () => ({ ok: {} }),
      getCard: async () => ({ ok: {} }),
      listCards: async () => ({ ok: {} }),
      whoami: async () => ({ ok: {} }),
    };
    return { host, sent };
  }

  test("built envelopes carry exactly the given members, never defaults or a sender", async () => {
    const { host, sent } = recorder();
    await callTool(host, "bob", "claim", { board: "B", message_id: "m", card_id: "C", generation: 2 });
    await callTool(host, "bob", "heartbeat", { board: "B", message_id: "m", card_id: "C", lease_epoch: 1, lease_ms: 5000 });
    await callTool(host, "bob", "transition", { board: "B", message_id: "m", card_id: "C", generation: 3, to: "failed" });
    await callTool(host, "bob", "link", { board: "B", message_id: "m", card_id: "C", generation: 1, prerequisite: "D" });
    const base = { v: 1, board: "B", message_id: "m", recipient: "@board" };
    expect(sent).toEqual([
      { ...base, kind: "card.claim", card: { id: "C", generation: 2 }, payload: {} },
      { ...base, kind: "card.heartbeat", card: { id: "C", lease_epoch: 1 }, payload: { lease_ms: 5000 } },
      { ...base, kind: "card.transition", card: { id: "C", generation: 3 }, payload: { to: "failed" } },
      { ...base, kind: "card.link", card: { id: "C", generation: 1 }, payload: { prerequisite: "D" } },
    ]);
  });

  test("get_card refuses a bad card ID without a call to the host, which would spend a read", async () => {
    const asked: string[] = [];
    const host: ToolHost = { ...recorder().host, getCard: async (_board, _agent, card) => (asked.push(card), { ok: {} }) };
    for (const card_id of ["", "a b", "x".repeat(129), "T1\n", "\ud800", "\u00e9"]) {
      expect(await callTool(host, "bob", "get_card", { board: "B", card_id })).toMatchObject({
        isError: true,
        structuredContent: { error: "bad_request", details: { path: "card_id" } },
      });
    }
    expect(asked).toEqual([]);
    for (const card_id of ["x".repeat(128), "a.b_c:d-1"]) await callTool(host, "bob", "get_card", { board: "B", card_id });
    expect(asked).toEqual(["x".repeat(128), "a.b_c:d-1"]);
    // A bad ID comes before a board this handler does not serve, as at the daemon.
    for (const [card_id, error] of [["a b", "bad_request"], ["T1", "wrong_board"]]) {
      expect(await callTool(onlyBoards(host, ["A"]), "bob", "get_card", { board: "B", card_id })).toMatchObject({
        isError: true,
        structuredContent: { error },
      });
    }
    expect(asked).toHaveLength(2);
  });

  test("list_cards refuses a bad argument without a call to the host, and passes on the good ones", async () => {
    const asked: unknown[] = [];
    const host: ToolHost = { ...recorder().host, listCards: async (_board, _agent, query) => (asked.push(query), { ok: {} }) };
    const role = "role must be owner, reviewer, holder or ready";
    const state = "state must be a card state";
    const after = "after is not a card ID";
    const limit = "limit must be an integer from 1 to 200";
    for (const [path, message, args] of [
      ["limit", limit, { limit: 0, role: "all" }],
      ["limit", limit, { limit: 201 }],
      ["limit", limit, { limit: "5" }],
      ["role", role, { role: "all", state: "lost" }],
      ["role", role, { role: 5 }],
      ["role", role, { role: null }],
      ["state", state, { state: "lost", after: "a b" }],
      ["state", state, { state: null }],
      ["after", after, { after: "a b" }],
      ["after", after, { after: "" }],
      ["after", after, { after: 1 }],
      ["agent", "unknown argument agent", { agent: "alice" }],
    ] as const) {
      // Before a board this handler does not serve too, as at the daemon.
      for (const to of [host, onlyBoards(host, ["A"])]) {
        const { structuredContent } = await callTool(to, "bob", "list_cards", { board: "B", ...args });
        expect(structuredContent).toEqual({ error: "bad_request", message, details: { path, retry: "changed" } });
      }
    }
    expect(asked).toEqual([]);
    const query = { role: "ready", state: "submitted", after: "T1", limit: 200 };
    await callTool(host, "bob", "list_cards", { board: "B" });
    await callTool(host, "bob", "list_cards", { board: "B", ...query });
    expect(asked).toEqual([{}, query]);
  });

  /** A host that records what each `inbox` call gives it. */
  function waiter() {
    const asked: unknown[] = [];
    const host: ToolHost = {
      ...recorder().host,
      inbox: async (board, agent, limit, wait) => (asked.push({ board, agent, limit, wait }), { ok: {} }),
    };
    return { host, asked };
  }

  test("inbox refuses a bad wait_ms or seen without a call to the host", async () => {
    const { host, asked } = waiter();
    const wait = "wait_ms must be an integer from 0 to 50000";
    const seen = "seen must be a non-negative integer";
    for (const [path, message, args] of [
      ["limit", "limit must be an integer from 1 to 200", { limit: 0, wait_ms: -1 }],
      ["wait_ms", wait, { wait_ms: -1, seen: -1 }],
      ["wait_ms", wait, { wait_ms: 1.5 }],
      ["wait_ms", wait, { wait_ms: 50_001 }],
      ["wait_ms", wait, { wait_ms: "5" }],
      ["wait_ms", wait, { wait_ms: null }],
      // Without a wait too, where `seen` has no effect.
      ["seen", seen, { seen: -1 }],
      ["seen", seen, { wait_ms: 5, seen: 0.5 }],
      ["seen", seen, { wait_ms: 5, seen: 2 ** 53 }],
      ["seen", seen, { wait_ms: 5, seen: null }],
    ] as const) {
      // Before a board this handler does not serve too, as at the daemon.
      for (const to of [host, onlyBoards(host, ["A"])]) {
        const { structuredContent } = await callTool(to, "bob", "inbox", { board: "B", ...args });
        expect(structuredContent).toEqual({ error: "bad_request", message, details: { path, retry: "changed" } });
      }
    }
    // No other tool waits.
    for (const path of ["wait_ms", "seen"]) {
      expect((await callTool(host, "bob", "ready", { board: "B", [path]: 1 })).structuredContent).toMatchObject({ error: "bad_request", details: { path } });
    }
    expect(asked).toEqual([]);
  });

  test("inbox gives the host a wait only when the caller asks for one", async () => {
    const { host, asked } = waiter();
    const signal = new AbortController().signal;
    const check = async () => undefined;
    const waited = expect.any(Function);
    const call = { board: "B", agent: "bob", limit: undefined };
    for (const [args, hold, wait] of [
      [{}, { signal, check }, undefined],
      [{ wait_ms: 0, seen: 4 }, { signal, check }, undefined],
      [{ seen: 4 }, undefined, undefined],
      [{ wait_ms: 1 }, undefined, { ms: 1, waited }],
      [{ wait_ms: 50_000, seen: 2 ** 53 - 1 }, undefined, { ms: 50_000, seen: 2 ** 53 - 1, waited }],
      [{ wait_ms: 300, seen: 0 }, { signal, check }, { ms: 300, seen: 0, signal, check, waited }],
    ] as const) {
      asked.length = 0;
      expect(await callTool(host, "bob", "inbox", { board: "B", ...args }, hold)).toEqual({ structuredContent: {} });
      await callTool(onlyBoards(host, ["B"]), "bob", "inbox", { board: "B", ...args }, hold);
      expect(asked).toStrictEqual([{ ...call, wait }, { ...call, wait }]);
    }
  });

  test("whoami and list_cards on a board this handler does not serve are refused", async () => {
    const host = onlyBoards(recorder().host, ["A"]);
    for (const tool of ["whoami", "list_cards"]) {
      expect(await callTool(host, "bob", tool, { board: "A" })).toMatchObject({ structuredContent: {} });
      expect(await callTool(host, "bob", tool, { board: "B" })).toMatchObject({ isError: true, structuredContent: { error: "wrong_board" } });
    }
  });

  test("a host failure throws instead of posing as a refusal", async () => {
    const host: ToolHost = {
      send: async () => ({ host_error: "disk full" }),
      inbox: async () => ({ host_error: "disk full" }),
      ack: async () => ({}),
      ready: async () => ({}),
      getCard: async () => ({}),
      listCards: async () => ({}),
      whoami: async () => ({}),
    };
    await expect(callTool(host, "a", "inbox", { board: "B" })).rejects.toThrow("disk full");
    await expect(callTool(host, "a", "claim", { board: "B", message_id: "m", card_id: "C", generation: 1 })).rejects.toThrow("disk full");
  });

  /** What an MCP client gets when the host answers every send with `answer`. */
  async function refusedWith(answer: Structured): Promise<Structured> {
    const { isError, structuredContent } = await callTool({ ...recorder().host, send: async () => answer }, "a", "send", { envelope: {} });
    expect(isError).toBe(true);
    return structuredContent as Structured;
  }

  test("every refusal says whether to repeat the call", async () => {
    const retry = async (error: string, details?: Structured) => (await refusedWith({ error, message: "m", details, status: 400 })).details.retry;
    for (const code of errorSchema.properties.error.enum) {
      const expected = (retries.codes as Record<string, string>)[code];
      expect([code, await retry(code), await retry(code, { added_later: 1 })]).toEqual([code, expected, expected]);
    }
    for (const [code, members] of Object.entries(retries.unless)) {
      for (const [member, values] of Object.entries(members)) {
        for (const [value, expected] of Object.entries(values)) expect([code, value, await retry(code, { [member]: value })]).toEqual([code, value, expected]);
      }
    }
    // A few beside the table, so that a mistake in it shows.
    expect(await retry("home_unreachable", { retry_after_ms: 1000 })).toBe("same");
    expect(await retry("stale_generation", { current: 8 })).toBe("changed");
    expect(await retry("stale_lease", { current: 2 })).toBe("no");
    expect(await retry("rate_limited", { retry_after_ms: 60_000, limit: "stored_bytes" })).toBe("no");
    expect(await retry("approval_denied", { limit: "open_approvals" })).toBe("same");
    expect(await retry("approval_denied", { limit: "held_bytes" })).toBe("changed");
    // A host's own policy names the limit: one that every object has a member of is no exception.
    for (const limit of ["constructor", "toString", "__proto__", 7, null]) {
      expect(await retry("rate_limited", { retry_after_ms: 1, limit })).toBe("same");
      expect(await retry("approval_denied", { limit })).toBe("no");
    }
  });

  test("a retry that is there already stays, and nothing else in details changes", async () => {
    const details = Object.freeze({ retry: "same", extra: 1 });
    expect(await refusedWith({ error: "no_edge", message: "m", details })).toEqual({ error: "no_edge", message: "m", details: { retry: "same", extra: 1 } });
    // Frozen, as a host may answer with one object many times: a write to it would throw.
    for (const retry of ["later", 1, null, ["same"]]) {
      const other = Object.freeze({ retry, extra: 1 });
      expect((await refusedWith({ error: "no_edge", message: "m", details: other })).details).toEqual({ retry: "no", extra: 1 });
    }
    // Not in section 10, or not an object: left as it is.
    for (const error of ["new_code", "constructor"]) expect(await refusedWith({ error, message: "m" })).toEqual({ error, message: "m" });
    for (const odd of ["text", null, [1]]) expect((await refusedWith({ error: "no_edge", message: "m", details: odd })).details).toEqual(odd);
  });

  test("a refusal the tools make themselves has a retry too", async () => {
    const { host } = recorder();
    const refusals = [
      await callTool(host, "a", "drop_table", {}),
      await callTool(host, "a", "inbox", { board: "B", added_later: 1 }),
      await callTool(host, "a", "inbox", {}),
      await callTool(onlyBoards(host, ["A"]), "a", "inbox", { board: "B" }),
    ];
    expect(refusals.map(({ structuredContent: { error, details } }) => [error, details])).toEqual([
      ["bad_request", { path: "name", retry: "changed" }],
      ["bad_request", { path: "added_later", retry: "changed" }],
      ["bad_request", { path: "board", retry: "changed" }],
      ["wrong_board", { retry: "changed" }],
    ]);
  });

  test("an unknown tool is a bad_request", async () => {
    expect(await callTool(recorder().host, "a", "drop_table", {})).toMatchObject({ isError: true, structuredContent: { error: "bad_request" } });
  });

  test("tool definitions match the spec's tool list", () => {
    expect(TOOL_DEFINITIONS.map((t) => t.name)).toEqual(["send", "inbox", "ack", "ready", "get_card", "list_cards", "claim", "heartbeat", "transition", "link", "whoami"]);
  });

  // Claude Code before 2.1.296 cuts server instructions and tool descriptions at 2,048 characters each.
  test("the instructions and descriptions fit in what clients keep", () => {
    const longest = serverInstructions("a".repeat(256), "01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(Buffer.byteLength(longest)).toBeLessThan(2048);
    for (const t of TOOL_DEFINITIONS) expect(Buffer.byteLength(t.description)).toBeLessThan(2048);
  });

  test("the instructions say who and where, with no placeholder left", () => {
    expect(serverInstructions("bob@cave")).toBe(`${text.instructions.join("\n")}\n\nYou are the agent \`bob@cave\`.`);
    expect(serverInstructions("bob@cave", "01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(
      `${text.instructions.join("\n")}\n\nYou are the agent \`bob@cave\`, and this is the board \`01ARZ3NDEKTSV4RRFFQ69G5FAV\`.`,
    );
  });

  test("every tool argument says what it is", () => {
    for (const t of TOOL_DEFINITIONS) {
      const properties = Object.entries(t.inputSchema.properties as Record<string, { description?: string }>);
      expect(properties.filter(([, p]) => !p.description).map(([name]) => `${t.name}.${name}`)).toEqual([]);
    }
  });

  // Every session of every agent pays for these bytes. The limit leaves little
  // room on purpose: raising it is a decision, for the change that needs it.
  test("the tool list stays under its size limit", () => {
    expect(Buffer.byteLength(JSON.stringify(TOOL_DEFINITIONS))).toBeLessThan(36_500);
  });

  test("every tool's outputSchema takes every refusal, one with a code or a member it does not know too", () => {
    for (const t of TOOL_DEFINITIONS) {
      const takes = fits(t.outputSchema);
      for (const error of [...errorSchema.properties.error.enum, "added_later"]) {
        expect([t.name, error, takes({ error, message: "m" })]).toEqual([t.name, error, true]);
        expect([t.name, error, takes({ error, message: "m", details: { added_later: null } })]).toEqual([t.name, error, true]);
      }
      expect([t.name, takes({ error: "no_edge" })]).toEqual([t.name, false]);
    }
  });

  test("the advertised inbox page is closed, except inside an envelope", () => {
    const takes = fits(TOOL_DEFINITIONS.find((t) => t.name === "inbox")!.outputSchema);
    const board = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const hash = `sha256:${"0".repeat(64)}`;
    const receipt = {
      v: 1, board, seq: 1, sender: "alice", message_id: "m", envelope: hash, prev: hash, committed_at: 1,
      key: `ed25519:${"A".repeat(43)}`, sig: "A".repeat(86),
    };
    const item = { dseq: 1, envelope: { added_later: 1 }, receipt };
    const page = { epoch: board, cursor: 0, items: [item] };
    expect(takes(page)).toBe(true);
    expect(takes({ ...page, added_later: 1 })).toBe(false);
    expect(takes({ ...page, items: [{ ...item, added_later: 1 }] })).toBe(false);
  });

  const input = (tool: string) => TOOL_DEFINITIONS.find((t) => t.name === tool)!.inputSchema as Structured;

  test("the send schema takes every kind an agent sends, and none that only the board writes", () => {
    const takes = fits(input("send"));
    const base = { v: 1, board: "01ARZ3NDEKTSV4RRFFQ69G5FAV", message_id: "m" };
    const toBob = { ...base, recipient: "bob" };
    const toBoard = { ...base, recipient: "@board" };
    const samples: Structured[] = [
      { ...toBob, kind: "message", reply_to: "a", card: { id: "C" }, payload: { text: "hi", list: [null] } },
      { ...toBob, kind: "assign", payload: {} },
      // Free-form, so members of other kinds may have any value here.
      { ...toBob, kind: "progress", reply_to: "a", payload: { status: "half done", to: 1, target: null } },
      { ...toBob, kind: "result", reply_to: "a", payload: { status: "completed", more: 1 } },
      { ...toBob, kind: "cancel", payload: { target: "a", why: "late" } },
      {
        ...toBoard,
        kind: "card.create",
        card: { id: "C" },
        payload: { title: "t", owner: "bob", reviewer: "carol", body: { a: null }, prerequisites: [{ card: "D", on_failure: "cancel" }] },
      },
      { ...toBoard, kind: "card.claim", card: { id: "C", generation: 1 }, payload: { lease_ms: 1000 } },
      { ...toBoard, kind: "card.heartbeat", card: { id: "C", lease_epoch: 0 }, payload: {} },
      { ...toBoard, kind: "card.transition", card: { id: "C", generation: 2, lease_epoch: 1 }, payload: { to: "input-required", awaiting: "review", reason: "r" } },
      { ...toBoard, kind: "card.link", card: { id: "C", generation: 1 }, payload: { prerequisite: "D", on_failure: "block" } },
      { ...toBoard, kind: "card.handoff", card: { id: "C", generation: 1 }, payload: { to: "bob" } },
    ];
    for (const envelope of samples) {
      expect([envelope.kind, takes({ envelope })]).toEqual([envelope.kind, true]);
      expect([envelope.kind, takes({ envelope: { ...envelope, sender: "alice" } })]).toEqual([envelope.kind, true]);
    }
    const variants = envelopeSchema.oneOf as { properties: { sender: { const?: string }; kind: { const?: string; enum?: string[] } } }[];
    const kinds = (byBoard: boolean) =>
      variants.filter((v) => (v.properties.sender.const === "@board") === byBoard).flatMap(({ properties: { kind } }) => kind.enum ?? [kind.const!]);
    expect(samples.map((s) => s.kind)).toEqual(kinds(false));
    expect(input("send").properties.envelope.properties.kind.enum).toEqual(kinds(false));
    expect(kinds(true)).toHaveLength(3);
    for (const kind of [...kinds(true), "card.delete"]) {
      expect([kind, takes({ envelope: { ...toBoard, kind, card: { id: "C" }, payload: {} } })]).toEqual([kind, false]);
    }
  });

  test("the schema of send does not decide what send takes", async () => {
    const { host, sent } = recorder();
    const envelopes = [{ v: 1, kind: "card.expire" }, { v: 1, kind: "message", added_later: 1 }, '{"v":1,"kind":"message"}'];
    for (const envelope of envelopes) await callTool(host, "a", "send", { envelope });
    expect(sent).toEqual(envelopes);
  });

  // The Claude API refuses a tool with one of the three at the root of its
  // input schema, and with it the whole request. A client that fills in a
  // default changes the bytes of the call, so a repeat of it is a `conflict`.
  test("no input schema has anyOf, oneOf or allOf at its root, or a default anywhere", () => {
    for (const t of TOOL_DEFINITIONS) {
      for (const word of ["anyOf", "oneOf", "allOf"]) expect(t.inputSchema).not.toHaveProperty(word);
      expect(JSON.stringify(t.inputSchema)).not.toContain('"default":');
    }
  });

  test("every member of the send envelope says what it is", () => {
    const silent: string[] = [];
    const walk = (schema: Structured, path: string) => {
      for (const [name, p] of Object.entries((schema.properties ?? {}) as Record<string, Structured>)) {
        if (!p.description) silent.push(`${path}/${name}`);
        walk(p, `${path}/${name}`);
      }
      for (const branch of schema.anyOf ?? []) walk(branch, path);
      if (schema.items) walk(schema.items, `${path}[]`);
    };
    walk(input("send"), "");
    expect(silent).toEqual([]);
  });

  // Codex rewrites an input schema of more than 5,000 bytes, and takes every
  // description out first. It counts its own form of the schema, which this
  // follows: no limits on values, `enum` for `const`, a `type` with each `enum`
  // and `properties` in each object.
  test("the schema of send fits in what Codex keeps", () => {
    const reduce = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(reduce);
      if (node === null || typeof node !== "object") return node;
      const { pattern: _p, minimum: _min, maximum: _max, minLength: _len, const: only, ...rest } = node as Structured;
      if (only !== undefined) rest.enum = [only];
      if (rest.enum !== undefined) rest.type ??= "string";
      if (rest.type === "object") rest.properties ??= {};
      return Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, reduce(v)]));
    };
    // Members that have such a name would be lost: there are none.
    expect(JSON.stringify(input("send"))).not.toMatch(/"(pattern|minimum|maximum|minLength|const)":\{/);
    expect(Buffer.byteLength(JSON.stringify(reduce(input("send"))))).toBeLessThan(5_000);
  });

  // Codex shows its model a tool's arguments as a type. For an object with a
  // choice beside its `properties` it shows the choice alone: the model then
  // never sees the shared members, and leaves out `card` for a card.create.
  test("no input schema has a choice beside properties", () => {
    const found: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (node === null || typeof node !== "object") return;
      if ("properties" in node && ["anyOf", "oneOf", "allOf"].some((k) => k in node)) found.push(path);
      for (const [k, v] of Object.entries(node)) walk(v, `${path}/${k}`);
    };
    for (const { name } of TOOL_DEFINITIONS) walk(input(name), name);
    expect(found).toEqual([]);
  });

  // The daemon builds the same definitions from the same files
  // (crates/daemon/src/federation/mcp.rs). Both sides check this digest of the
  // canonical form, so they cannot drift apart.
  test("tool definitions match the committed digest", () => {
    const digest = new Bun.CryptoHasher("sha256").update(canonicalize(TOOL_DEFINITIONS as unknown as Value)).digest("hex");
    const committed = readFileSync(new URL("./tool-definitions.sha256", import.meta.url), "utf8").trim();
    expect(digest).toBe(committed);
  });
});
