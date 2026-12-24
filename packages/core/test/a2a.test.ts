// The outward A2A projection (a2a.ts): the card-to-task projection, the
// Agent Card and its signature, the JSON-RPC surface against a fake host,
// and the Bun handler on a real BoardHost (that part needs the release wasm
// build). Visibility and both hosts are covered by the conformance suite
// (packages/conformance/src/cases/a2a.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize } from "@caravanserai/jcs";
import {
  a2aCall,
  a2aHandler,
  agentCard,
  type CardQuery,
  type CardRecord,
  cryptoKeySigner,
  signAgentCard,
  TASK_STATES,
  type TaskHost,
  toTask,
  verifyAgentCard,
} from "../src/a2a";
import { BoardHost } from "../src/host";

const BOARD = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

type Out = Record<string, any>;

const card = (extra: Partial<CardRecord> = {}): CardRecord => ({ id: "T1", state: "working", generation: 4, title: "t", owner: "alice", ...extra });

describe("toTask", () => {
  test("every card state is its A2A 1.0 TaskState; nothing else is invented", () => {
    expect(Object.keys(TASK_STATES).sort()).toEqual(["canceled", "completed", "failed", "input-required", "rejected", "submitted", "working"]);
    expect(Object.values(TASK_STATES)).not.toContain("TASK_STATE_AUTH_REQUIRED");
    for (const [state, task] of Object.entries(TASK_STATES)) expect(toTask(BOARD, card({ state })).status.state).toBe(task);
    for (const state of ["auth-required", "unknown", "toString", "TASK_STATE_WORKING"]) {
      expect(() => toTask(BOARD, card({ state }))).toThrow(/not a card state/);
    }
  });

  test("the board is the context, the generation is in metadata, and absent members stay absent", () => {
    expect(toTask(BOARD, card())).toEqual({
      id: "T1",
      contextId: BOARD,
      status: { state: "TASK_STATE_WORKING" },
      metadata: { caravanserai: { board: BOARD, generation: 4, title: "t", owner: "alice" } },
    });
    const party = toTask(BOARD, card({ lease_epoch: 2, holder: "bob", reviewer: "carol", state: "input-required", awaiting: "input" }));
    expect(party.metadata.caravanserai).toEqual({ board: BOARD, generation: 4, title: "t", owner: "alice", lease_epoch: 2, holder: "bob", reviewer: "carol", awaiting: "input" });
    // No history and no artifacts: a card has neither.
    expect(Object.keys(party).sort()).toEqual(["contextId", "id", "metadata", "status"]);
  });
});

describe("Agent Card", () => {
  const url = `https://a.test/boards/${BOARD}/a2a`;

  test("has every member A2A 1.0 requires, and no empty lists", () => {
    const c = agentCard(BOARD, url) as Out;
    for (const m of ["name", "description", "supportedInterfaces", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"]) {
      expect(c[m]).toBeDefined();
    }
    expect(c.supportedInterfaces).toEqual([{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }]);
    expect(c.skills[0]).toMatchObject({ id: "cards", name: expect.any(String), description: expect.any(String), tags: expect.any(Array) });
    // A2A 8.4.1 drops empty lists before signing; the card has none to drop.
    const empty = (v: unknown): boolean =>
      Array.isArray(v) ? v.length === 0 || v.some(empty) : v !== null && typeof v === "object" ? Object.values(v).some(empty) : false;
    expect(empty(c)).toBe(false);
    expect(agentCard(BOARD, url, { name: "n", provider: { organization: "o", url: "https://o.test" } })).toMatchObject({
      name: "n",
      provider: { organization: "o", url: "https://o.test" },
    });
  });

  test("signs as a JWS over the RFC 8785 card, verifies, and fails on any change", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const signed = (await signAgentCard(agentCard(BOARD, url), cryptoKeySigner("card-1", pair.privateKey))) as Out;
    expect(signed.signatures).toHaveLength(1);
    const [sig] = signed.signatures;
    expect(JSON.parse(Buffer.from(sig.protected, "base64url").toString())).toEqual({ alg: "EdDSA", kid: "card-1", typ: "JOSE" });
    // The signing input is exactly header.payload over the canonical card without signatures.
    const { signatures: _, ...body } = signed;
    const input = `${sig.protected}.${Buffer.from(canonicalize(body)).toString("base64url")}`;
    expect(
      await crypto.subtle.verify({ name: "Ed25519" }, pair.publicKey, Buffer.from(sig.signature, "base64url"), new TextEncoder().encode(input)),
    ).toBe(true);
    expect(await verifyAgentCard(signed, raw)).toBe(true);
    // Member order does not matter (canonical form); any changed value does.
    expect(await verifyAgentCard(Object.fromEntries(Object.entries(signed).reverse()), raw)).toBe(true);
    expect(await verifyAgentCard({ ...signed, description: "changed" }, raw)).toBe(false);
    // A key of the wrong length verifies nothing instead of throwing.
    expect(await verifyAgentCard(signed, raw.slice(0, 16))).toBe(false);
    expect(await verifyAgentCard({ ...signed, signatures: [{ ...sig, signature: sig.signature.replace(/^./, (c: string) => (c === "A" ? "B" : "A")) }] }, raw)).toBe(false);
    const other = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
    expect(await verifyAgentCard(signed, new Uint8Array(await crypto.subtle.exportKey("raw", other.publicKey)))).toBe(false);
    expect(await verifyAgentCard(agentCard(BOARD, url), raw)).toBe(false);
    // A valid signature under a header that names no key is not accepted.
    const bare = Buffer.from(canonicalize({ alg: "EdDSA", typ: "JOSE" })).toString("base64url");
    const bareInput = `${bare}.${Buffer.from(canonicalize(body)).toString("base64url")}`;
    const bareSig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(bareInput))).toString("base64url");
    expect(await verifyAgentCard({ ...body, signatures: [{ protected: bare, signature: bareSig }] }, raw)).toBe(false);
  });

  test("a signer that returns a wrong-sized signature is refused", async () => {
    await expect(signAgentCard(agentCard(BOARD, url), { kid: "k", sign: () => new Uint8Array(10) })).rejects.toThrow(/64-byte/);
  });
});

describe("JSON-RPC", () => {
  function fakeHost(answer: (q: CardQuery) => Out | Promise<Out>) {
    const queries: CardQuery[] = [];
    const host: TaskHost = {
      async cards(_board, _agent, q) {
        queries.push(q);
        return answer(q);
      },
    };
    return { host, queries };
  }
  const page = (cards: CardRecord[], more = false, total = cards.length) => ({ ok: { cards, total, more } });

  async function call(host: TaskHost, body: unknown, headers: Record<string, string> = { "a2a-version": "1.0" }, onError: (e: unknown) => void = () => {}) {
    const req = new Request("https://a.test/a2a", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    const res = await a2aCall(host, BOARD, "alice", req, { onError });
    return { status: res.status, body: (await res.json()) as Out };
  }
  const rpc = (method: string, params?: unknown, id: unknown = 1) => ({ jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) });

  test("GetTask reads one card; one the host does not return is not found", async () => {
    const { host, queries } = fakeHost((q) => page(q.card === "T1" ? [card()] : []));
    expect((await call(host, rpc("GetTask", { id: "T1", historyLength: 3 }))).body).toEqual({ jsonrpc: "2.0", id: 1, result: toTask(BOARD, card()) });
    expect(queries[0]).toEqual({ card: "T1", limit: 1 });
    const missing = (await call(host, rpc("GetTask", { id: "T9" }, "x"))).body;
    expect(missing).toMatchObject({ id: "x", error: { code: -32001, data: [{ reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org", metadata: { taskId: "T9" } }] } });
    expect((await call(host, rpc("GetTask", {}))).body.error.code).toBe(-32602);
    expect((await call(host, rpc("GetTask", { id: "T1", tenant: "t" }))).body.error.code).toBe(-32001);
  });

  test("ListTasks passes filters and page size, and returns an opaque token for the next page", async () => {
    const { host, queries } = fakeHost(() => page([card({ id: "A", updated: 9 }), card({ id: "B", updated: 7 })], true, 5));
    const first = (await call(host, rpc("ListTasks", { pageSize: 2, status: "TASK_STATE_WORKING" }))).body.result;
    expect(queries[0]).toEqual({ limit: 2, state: "working" });
    expect(first).toMatchObject({ pageSize: 2, totalSize: 5 });
    expect(first.nextPageToken).not.toBe("");
    await call(host, rpc("ListTasks", { pageToken: first.nextPageToken }));
    // The token carries the last card's recency key and id.
    expect(queries[1]).toEqual({ limit: 50, after_updated: 7, after: "B" });
    // UNSPECIFIED is no filter; a timestamp filter cannot be honored.
    await call(host, rpc("ListTasks", { status: "TASK_STATE_UNSPECIFIED" }));
    expect(queries[2]).toEqual({ limit: 50 });
    expect((await call(host, rpc("ListTasks", { statusTimestampAfter: "2026-01-01T00:00:00Z" }))).body.error).toMatchObject({
      code: -32004,
    });
    for (const params of [{ includeArtifacts: "yes" }, { pageToken: 5 }, { pageSize: 2.5 }, []]) {
      expect((await call(host, rpc("ListTasks", params))).body.error.code).toBe(-32602);
    }
    expect(queries).toHaveLength(3);
  });

  test("an empty contextId matches no task; only the board's own id matches", async () => {
    const { host, queries } = fakeHost(() => page([card()]));
    expect((await call(host, rpc("ListTasks", { contextId: "" }))).body.result).toEqual({ tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 });
    expect(queries).toEqual([]);
    expect((await call(host, rpc("ListTasks", { contextId: BOARD }))).body.result.tasks).toHaveLength(1);
  });

  test("bad params never hide an unknown or unsupported method", async () => {
    const { host, queries } = fakeHost(() => page([]));
    expect((await call(host, rpc("SendMessage", []))).body.error.code).toBe(-32004);
    expect((await call(host, { jsonrpc: "2.0", id: 1, method: "CancelTask", params: null })).body.error.code).toBe(-32004);
    expect((await call(host, rpc("tasks/list", "x"))).body.error.code).toBe(-32601);
    expect((await call(host, rpc("GetTask", []))).body.error.code).toBe(-32602);
    expect(queries).toEqual([]);
  });

  test("malformed requests: parse error, batch, no id, not 2.0", async () => {
    const { host } = fakeHost(() => page([]));
    expect((await call(host, "{")).body).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "invalid JSON payload" } });
    expect((await call(host, [rpc("ListTasks")])).body.error.code).toBe(-32600);
    expect((await call(host, { jsonrpc: "2.0", method: "ListTasks" })).body.error.code).toBe(-32600);
    expect((await call(host, { jsonrpc: "1.0", id: 3, method: "ListTasks" })).body).toMatchObject({ id: 3, error: { code: -32600 } });
    const get = await a2aCall(host, BOARD, "alice", new Request("https://a.test/a2a"));
    expect(get.status).toBe(405);
  });

  test("version: 1.0 only; no header means 0.3", async () => {
    const { host, queries } = fakeHost(() => page([]));
    for (const headers of [{}, { "a2a-version": "0.3" }, { "a2a-version": "2.0" }] as Record<string, string>[]) {
      expect((await call(host, rpc("ListTasks"), headers)).body.error).toMatchObject({ code: -32009, data: [{ metadata: { supported: "1.0" } }] });
    }
    expect(queries).toEqual([]);
  });

  test("a host failure is an internal error with a fixed message; a board that moved meanwhile is 409 moved", async () => {
    const reported: unknown[] = [];
    const failing = fakeHost(() => ({ host_error: "disk on fire at /srv/x.sqlite" }));
    const failed = await call(failing.host, rpc("ListTasks"), undefined, (e: unknown) => void reported.push(e));
    expect(failed.body).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "internal error" } });
    expect(String(reported[0])).toContain("disk on fire");
    const moved = fakeHost(() => ({ error: "moved", message: "m", details: { home: "https://b.test/boards/x" }, status: 409 }));
    const r = await call(moved.host, rpc("GetTask", { id: "T1" }));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "moved", message: `board ${BOARD} has moved`, details: { home: "https://b.test/boards/x" } });
    const gone = await call(fakeHost(() => ({ error: "wrong_board", message: "m", status: 400 })).host, rpc("ListTasks"));
    expect(gone.status).toBe(404);
  });

  test("a read over the limit is A2A's system error, with how long to wait", async () => {
    const reported: unknown[] = [];
    const limited = fakeHost(() => ({ error: "rate_limited", message: "m", details: { retry_after_ms: 50, limit: "reads_per_agent" }, status: 429 }));
    for (const request of [rpc("GetTask", { id: "T1" }), rpc("ListTasks")]) {
      const r = await call(limited.host, request, undefined, (e) => void reported.push(e));
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32603,
          message: "rate limit exceeded; retry later",
          data: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "RATE_LIMITED",
              domain: "caravanserai",
              metadata: { retryAfterMs: "50", limit: "reads_per_agent" },
            },
            { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0.05s" },
          ],
        },
      });
    }
    // It is an answer, not a failure of the host.
    expect(reported).toEqual([]);
  });

  test("a card the host returns in a state that is no card state is an internal error, never a task", async () => {
    const { host } = fakeHost(() => page([card({ state: "auth-required" })]));
    expect((await call(host, rpc("ListTasks"))).body.error.code).toBe(-32603);
  });
});

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("a2aHandler on a BoardHost", () => {
  let dir: string;
  let host: BoardHost;
  let board: string;
  let pair: CryptoKeyPair;
  const tokens: Record<string, string> = { "tok-alice": "alice" };
  let handle: (req: Request) => Promise<Response | undefined>;
  const locator = (b: string) => `https://a.test/boards/${b}`;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-a2a-"));
    host = await BoardHost.start({
      dir,
      wasm: readFileSync(WASM),
      locator,
      policy: () => ({
        now: () => Date.now(),
        edge: (_s, r, a) => r === "@board" && a === "card.create",
        admit: () => undefined,
        approve: () => ({ approval: "allow" }),
      }),
    });
    board = (await host.create()).board;
    pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
    handle = a2aHandler({
      host,
      locator,
      authenticate: (t, b) => {
        if (b !== board) throw new Error("wrong board passed to the token check");
        if (t === "tok-throw") throw new Error("issuer unreachable");
        return tokens[t];
      },
      cardSigner: () => cryptoKeySigner("card-1", pair.privateKey),
      onError: () => {},
    });
    await host.send("alice", { v: 1, board, message_id: "c1", recipient: "@board", kind: "card.create", card: { id: "T1" }, payload: { title: "one" } });
  });

  afterAll(async () => {
    await host?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const post = (b: string, auth?: string) =>
    handle(
      new Request(`http://localhost/boards/${b}/a2a`, {
        method: "POST",
        headers: { "a2a-version": "1.0", ...(auth && { authorization: `Bearer ${auth}` }) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "T1" } }),
      }),
    );

  test("other paths pass through", async () => {
    expect(await handle(new Request("http://localhost/mcp", { method: "POST" }))).toBeUndefined();
    expect(await handle(new Request(`http://localhost/boards/${board}/home`))).toBeUndefined();
    expect(await handle(new Request(`http://localhost/x/boards/${board}/a2a`))).toBeUndefined();
  });

  test("a signed Agent Card naming the board's home, without a token", async () => {
    const res = (await handle(new Request(`http://localhost/boards/${board}/.well-known/agent-card.json`)))!;
    expect(res.status).toBe(200);
    const c = (await res.json()) as Out;
    expect(c.supportedInterfaces[0].url).toBe(`${locator(board)}/a2a`);
    expect(await verifyAgentCard(c, new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)))).toBe(true);
    const head = (await handle(new Request(`http://localhost/boards/${board}/.well-known/agent-card.json`, { method: "HEAD" })))!;
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  test("a card signer needs the locator option; unsigned cards do not", async () => {
    const authenticate = () => undefined;
    const cardSigner = () => cryptoKeySigner("card-1", pair.privateKey);
    expect(() => a2aHandler({ host, authenticate, cardSigner })).toThrow(/locator/);
    const unsigned = (await a2aHandler({ host, authenticate })(new Request(`http://localhost/boards/${board}/.well-known/agent-card.json`)))!;
    expect(await unsigned.json()).not.toHaveProperty("signatures");
  });

  test("the token check: 401 without or with a refused token, 503 when it fails, then the task", async () => {
    expect((await post(board))!.status).toBe(401);
    expect((await post(board, "tok-nobody"))!.status).toBe(401);
    expect((await post(board, "tok-throw"))!.status).toBe(503);
    const ok = (await post(board, "tok-alice"))!;
    expect(((await ok.json()) as Out).result).toMatchObject({ id: "T1", status: { state: "TASK_STATE_SUBMITTED" }, metadata: { caravanserai: { owner: "alice" } } });
  });

  test("a board this host does not have is 404 wrong_board, card and endpoint alike", async () => {
    const other = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    expect((await post(other, "tok-alice"))!.status).toBe(404);
    const c = (await handle(new Request(`http://localhost/boards/${other}/.well-known/agent-card.json`)))!;
    expect(c.status).toBe(404);
    expect(await c.json()).toMatchObject({ error: "wrong_board" });
  });
});
