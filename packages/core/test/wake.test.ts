// The Bun host's partyline wake stream (wake.ts) on a real Bun.serve, driven
// over WebSockets as a partyline client, with the MCP endpoint and the home
// route on the same server. It mirrors the Durable Object host's coverage in
// packages/worker/test/worker.test.ts. Needs the release wasm build.

import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { createSealKey } from "../src/seal";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Admission } from "../src/admission";
import type { Policy } from "../src/bun";
import { homeHandler } from "../src/home";
import { BoardHost, type WakeSocket } from "../src/host";
import { mcpHandler } from "../src/mcp";
import { type TokenResult, type TokenStanding, type Verified, type WakeData, type WakeHost, wakeHandler } from "../src/wake";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const TOKENS: Record<string, string> = { "tok-alice": "alice", "tok-bob": "bob", "tok-board": "@board" };

const policy: Policy = {
  now: () => Date.now(),
  edge: (s, r, k) => s === "alice" && r === "bob" && k === "message",
  admit: () => undefined,
  approve: () => ({ approval: "allow" }),
};

type Frame = { t: string; [k: string]: any };

/** A partyline client socket that collects frames. */
function partyline(url: string, init?: { headers: Record<string, string> }) {
  const frames: Frame[] = [];
  const raw: string[] = [];
  let closed: { code: number; reason: string } | undefined;
  const ws = init ? new WebSocket(url, init as unknown as string[]) : new WebSocket(url);
  ws.onmessage = (e) => {
    const text = String(e.data);
    raw.push(text);
    if (text !== "pong") frames.push(JSON.parse(text) as Frame);
  };
  ws.onclose = (e) => {
    closed = { code: e.code, reason: e.reason };
  };
  const until = async (check: () => boolean, what: string, ms = 30_000) => {
    const end = performance.now() + ms;
    while (!check()) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${what}; frames ${JSON.stringify(frames)}; closed ${JSON.stringify(closed)}`);
      await Bun.sleep(10);
    }
  };
  return {
    ws,
    frames,
    raw,
    until,
    /** Wait for the close the server sends right after accepting. */
    async closedWith() {
      await until(() => closed !== undefined, "close");
      return closed!;
    },
    async close() {
      ws.close(1000);
      await until(() => closed !== undefined, "close");
    },
  };
}

const message = (board: string, id: string, kind = "message") => ({ v: 1, board, message_id: id, recipient: "bob", kind, payload: {} });

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "caravanserai-wake-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A host and one Bun.serve with the wake stream, the home route and MCP on it. */
async function serve(dir = tempDir(), authenticate: (t: string) => TokenResult | Promise<TokenResult> = (t) => TOKENS[t], more: Partial<Policy> = {}) {
  const host = await BoardHost.start({
    dir,
    wasm: readFileSync(WASM),
    policy: () => ({ ...policy, ...more }),
    onError: () => {},
    locator: (b) => `https://a.test/boards/${b}`,
  });
  let open = true;
  const stopHost = async () => {
    if (!open) return;
    open = false;
    server.stop(true);
    await host.close();
  };
  cleanup.push(stopHost);
  const wake = wakeHandler({ host, authenticate, onError: () => {} });
  const home = homeHandler(host);
  const mcp = mcpHandler({ host, authenticate });
  const server = Bun.serve({
    port: 0,
    websocket: wake.websocket,
    async fetch(req, srv) {
      const r = await wake.fetch(req, srv);
      if (r !== undefined) return r ?? undefined;
      return (await home(req)) ?? mcp(req);
    },
  });
  const base = `127.0.0.1:${server.port}`;
  const wakeUrl = (board: string, agent: string, query: string) =>
    `ws://${base}/boards/${board}/partyline/wake/${encodeURIComponent(agent)}?${query}`;
  return { host, server, base, wakeUrl, stop: stopHost };
}

describe.skipIf(!present)("Bun host: partyline wake stream", () => {
  test("Hello, live wake events after an MCP send, replay from a cursor, Reset for another epoch, heartbeat", async () => {
    const { host, base, wakeUrl } = await serve();
    const { board } = await host.create();

    const bob = partyline(wakeUrl(board, "bob", "v=1&token=tok-bob"));
    await bob.until(() => bob.frames.length >= 1, "hello");
    const hello = bob.frames[0]!;
    expect(hello).toMatchObject({ t: "hello", v: 1, mode: "log" });
    const [epoch, head] = (hello.head as string).split(".").map(Number) as [number, number];

    const c = new Client({ name: "test", version: "1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { Authorization: "Bearer tok-alice" } } }),
    );
    for (const id of ["w1", "w2"]) {
      const r = await c.callTool({ name: "send", arguments: { envelope: message(board, id) } });
      expect(r.isError).not.toBe(true);
    }
    await c.close();
    await bob.until(() => bob.frames.length >= 3, "two events");
    expect(bob.frames[1]).toMatchObject({
      t: "event",
      seq: head + 1,
      event: { v: 1, board, recipient: "bob", kind: "message", dseq: expect.any(Number), seq: expect.any(Number) },
    });
    expect(bob.frames[2]).toMatchObject({ t: "event", seq: head + 2 });

    bob.ws.send("ping");
    await bob.until(() => bob.raw.includes("pong"), "pong");
    await bob.close();

    // Reconnect from the first event's cursor: exactly the one after it.
    const back = partyline(wakeUrl(board, "bob", `v=1&token=tok-bob&cursor=${epoch}.${head + 1}`));
    await back.until(() => back.frames.length >= 2, "replay");
    expect(back.frames.map((f) => f.t)).toEqual(["hello", "event"]);
    expect(back.frames[1]).toMatchObject({ seq: head + 2 });
    await back.close();

    // Caught up: Hello alone.
    const current = partyline(wakeUrl(board, "bob", `v=1&token=tok-bob&cursor=${epoch}.${head + 2}`));
    await current.until(() => current.frames.length >= 1, "hello");
    await Bun.sleep(50);
    expect(current.frames).toEqual([{ t: "hello", v: 1, mode: "log", head: `${epoch}.${head + 2}` }]);
    await current.close();

    const reset = partyline(wakeUrl(board, "bob", `v=1&token=tok-bob&cursor=${epoch === 1 ? 2 : epoch - 1}.1`));
    await reset.until(() => reset.frames.length >= 2, "reset");
    expect(reset.frames[1]).toEqual({ t: "reset", head: `${epoch}.${head + 2}` });
    await reset.close();

    // Each agent reads only its own channel: alice saw none of bob's events.
    const alice = partyline(wakeUrl(board, "alice", "v=1&token=tok-alice"));
    await alice.until(() => alice.frames.length >= 1, "hello");
    expect(alice.frames[0]).toMatchObject({ t: "hello", head: expect.stringMatching(/\.0$/) });
    await alice.close();
  });

  test("events are stored with the write: a refused write publishes nothing, and the log outlives a restart", async () => {
    const dir = tempDir();
    const first = await serve(dir);
    const { board } = await first.host.create();
    const bob = partyline(first.wakeUrl(board, "bob", "v=1&token=tok-bob"));
    await bob.until(() => bob.frames.length >= 1, "hello");
    const [epoch, head] = (bob.frames[0]!.head as string).split(".").map(Number) as [number, number];

    // Refused by the edge policy: no event is sent and none is stored.
    expect(await first.host.send("alice", message(board, "r1", "other"))).toHaveProperty("error");
    expect(await first.host.send("alice", message(board, "m1"))).toHaveProperty("ok");
    await bob.until(() => bob.frames.length >= 2, "event");
    await Bun.sleep(50);
    expect(bob.frames.slice(1)).toEqual([expect.objectContaining({ t: "event", seq: head + 1 })]);
    const listened: unknown[] = [];
    first.host.subscribe((e) => listened.push(e));
    expect(await first.host.send("alice", message(board, "m2"))).toHaveProperty("ok");
    await bob.until(() => bob.frames.length >= 3, "second event");
    expect(listened).toEqual([bob.frames[2]!.event]);

    // Closing the host closes the socket; a new host on the same directory
    // replays from the board's own store.
    await first.stop();
    expect(await bob.closedWith()).toMatchObject({ code: 1001 });
    const second = await serve(dir);
    const back = partyline(second.wakeUrl(board, "bob", `v=1&token=tok-bob&cursor=${epoch}.${head}`));
    await back.until(() => back.frames.length >= 3, "replay");
    expect(back.frames.map((f) => [f.t, f.seq])).toEqual([
      ["hello", undefined],
      ["event", head + 1],
      ["event", head + 2],
    ]);
    expect(back.frames[0]).toMatchObject({ head: `${epoch}.${head + 2}` });
    expect(back.frames[1]!.event).toEqual(bob.frames[1]!.event);
    await back.close();
  });

  test("refusals: accepted, then closed with the protocol's code", async () => {
    let fail = false;
    const { host, wakeUrl } = await serve(undefined, (t) => {
      if (fail) throw new Error("issuer unreachable");
      return TOKENS[t];
    });
    const { board } = await host.create();
    const closed = async (url: string, headers?: Record<string, string>) => partyline(url, headers && { headers }).closedWith();

    expect(await closed(wakeUrl(board, "bob", "v=1"))).toMatchObject({ code: 4401 });
    expect(await closed(wakeUrl(board, "bob", "v=1&token=nope"))).toMatchObject({ code: 4401 });
    // A board name is never an agent.
    expect(await closed(wakeUrl(board, "@board", "v=1&token=tok-board"))).toMatchObject({ code: 4401 });
    // An agent reads only its own channel.
    expect(await closed(wakeUrl(board, "bob", "v=1&token=tok-alice"))).toMatchObject({ code: 4403 });
    expect(await closed(wakeUrl(board, "bob", "token=tok-bob"))).toMatchObject({ code: 4400 });
    expect(await closed(wakeUrl(board, "bob", "v=2&token=tok-bob"))).toMatchObject({ code: 4426 });
    expect(await closed(wakeUrl(board, "bob", "v=1&token=tok-bob&cursor=junk"))).toMatchObject({ code: 4400 });
    expect(await closed(wakeUrl(board, "bob", "v=1&token=tok-bob&cursor=0.1"))).toMatchObject({ code: 4400 });
    expect(await closed(wakeUrl(board, "bob", "v=1&token=tok-bob").replace("/wake/", "/other/"))).toMatchObject({ code: 4400 });
    expect(await closed(wakeUrl(board, "bob", "v=1&token=tok-bob").replace("/bob?", "/%E0%A4%A?"))).toMatchObject({ code: 4400 });
    // A board this host does not have.
    expect(await closed(wakeUrl("01ARZ3NDEKTSV4RRFFQ69G5FAV", "bob", "v=1&token=tok-bob"))).toMatchObject({ code: 4403 });
    // A header token is used as it is: a bad one is not rescued by the query.
    expect(await closed(wakeUrl(board, "bob", "v=1&token=tok-bob"), { Authorization: "Bearer nope" })).toMatchObject({ code: 4401 });
    // A token check that fails is a server error, which a client retries.
    fail = true;
    expect(await closed(wakeUrl(board, "bob", "v=1&token=tok-bob"))).toMatchObject({ code: 1011 });
    fail = false;

    // The token also works in the Authorization header (native clients).
    const header = partyline(wakeUrl(board, "bob", "v=1"), { headers: { Authorization: "Bearer tok-bob" } });
    await header.until(() => header.frames.length >= 1, "hello");
    expect(header.frames[0]).toMatchObject({ t: "hello" });
    await header.close();
  });

  test("plain HTTP on the wake path: 426 after the token check, 409 moved before it; other paths pass through", async () => {
    const { host, base } = await serve();
    const { board } = await host.create();
    const get = (b: string, headers: Record<string, string> = {}) => fetch(`http://${base}/boards/${b}/partyline/wake/bob?v=1`, { headers });
    expect((await get(board)).status).toBe(401);
    expect((await get(board, { Authorization: "Bearer nope" })).status).toBe(401);
    expect((await get(board, { Authorization: "Bearer tok-bob" })).status).toBe(426);
    expect((await fetch(`http://${base}/boards/${board}/home`)).status).toBe(200);
    await host.move(board, `https://b.test/boards/${board}`, (await createSealKey()).publicKey);
    const moved = await get(board);
    expect(moved.status).toBe(409);
    expect(await moved.json()).toEqual({ error: "moved", message: `board ${board} has moved`, details: { home: `https://b.test/boards/${board}` } });
  });

  test("a move closes every open wake socket on the board with 4403, and later connects are refused before the token check", async () => {
    const { host, wakeUrl } = await serve();
    const { board } = await host.create();
    const other = (await host.create()).board;
    const bob = partyline(wakeUrl(board, "bob", "v=1&token=tok-bob"));
    const alice = partyline(wakeUrl(board, "alice", "v=1&token=tok-alice"));
    const elsewhere = partyline(wakeUrl(other, "bob", "v=1&token=tok-bob"));
    await bob.until(() => bob.frames.length >= 1, "hello");
    await alice.until(() => alice.frames.length >= 1, "hello");
    await elsewhere.until(() => elsewhere.frames.length >= 1, "hello");

    await host.move(board, `https://b.test/boards/${board}`, (await createSealKey()).publicKey);
    expect(await bob.closedWith()).toMatchObject({ code: 4403 });
    expect(await alice.closedWith()).toMatchObject({ code: 4403 });
    expect(await partyline(wakeUrl(board, "bob", "v=1&token=tok-bob")).closedWith()).toMatchObject({ code: 4403 });
    expect(await partyline(wakeUrl(board, "bob", "v=1")).closedWith()).toMatchObject({ code: 4403 });

    // Another board's stream is untouched.
    expect(await host.send("alice", message(other, "m1"))).toHaveProperty("ok");
    await elsewhere.until(() => elsewhere.frames.length >= 2, "event");
    await elsewhere.close();
  });

  test("a stream closes with 4401 when its token expires, and one without an expiry stays open", async () => {
    // The clock stands still until both streams have their event, so a slow machine takes none of the token's life.
    setSystemTime(new Date());
    let life = 1;
    let expiresAt = 0;
    const check = (t: string) => (t === "short" ? { agent: "bob", expiresAt: (expiresAt = Date.now() / 1000 + life) } : TOKENS[t]);
    const { host, wakeUrl } = await serve(undefined, check, { admission: new Admission({ wakeConnections: 2 }) });
    const { board } = await host.create();
    const short = partyline(wakeUrl(board, "bob", "v=1&token=short"));
    const long = partyline(wakeUrl(board, "bob", "v=1&token=tok-bob"));
    await Promise.all([short, long].map((s) => s.until(() => s.frames.length === 1, "Hello")));
    expect(await host.send("alice", message(board, "m1"))).toHaveProperty("ok");
    await Promise.all([short, long].map((s) => s.until(() => s.frames.length === 2, "the event")));

    setSystemTime();
    expect(await short.closedWith()).toEqual({ code: 4401, reason: "token expired" });
    expect(Date.now() / 1000).toBeGreaterThanOrEqual(expiresAt);
    expect(await host.send("alice", message(board, "m2"))).toHaveProperty("ok");
    await long.until(() => long.frames.length === 3, "the second event");
    expect(short.frames).toHaveLength(2);

    // A token that has expired by the time the stream opens gets nothing.
    life = -1;
    const late = partyline(wakeUrl(board, "bob", "v=1&token=short"));
    expect(await late.closedWith()).toEqual({ code: 4401, reason: "token expired" });
    expect(late.frames).toEqual([]);
    // Neither holds one of the agent's streams any more.
    const next = partyline(wakeUrl(board, "bob", "v=1&token=tok-bob"));
    await next.until(() => next.frames.length === 1, "Hello");
    await Promise.all([long.close(), next.close()]);
  });

  /** An accepted stream on a socket whose client never answers a close, so the handler hears of none. */
  async function silent(host: BoardHost, board: string, expiresAt: number) {
    const wake = wakeHandler({ host, authenticate: () => ({ agent: "bob", expiresAt }), onError: () => {} });
    let data: WakeData | undefined;
    const req = new Request(`http://127.0.0.1/boards/${board}/partyline/wake/bob?v=1`, { headers: { Authorization: "Bearer t", upgrade: "websocket" } });
    expect(await wake.fetch(req, { upgrade: (_, o) => ((data = o.data), true) })).toBeNull();
    const closes: number[] = [];
    const ws = { data: data!, send: () => 1, close: (code: number) => void closes.push(code) } as never;
    cleanup.push(() => wake.websocket.close!(ws, 1000, ""));
    await wake.websocket.open!(ws);
    return { closes };
  }

  test("a token that expires past the timer's range arms one timer within it", async () => {
    const { host } = await serve();
    const { board } = await host.create();
    const timer = spyOn(globalThis, "setTimeout");
    try {
      const { closes } = await silent(host, board, Date.now() / 1_000 + 40 * 24 * 60 * 60);
      // A delay past 2^31 - 1 fires after 1 ms, again and again.
      await Bun.sleep(100);
      const delays = timer.mock.calls.map(([, ms]) => ms ?? 0).filter((ms) => ms > 1_000_000_000);
      expect(delays).toEqual([2 ** 31 - 1]);
      expect(closes).toEqual([]);
    } finally {
      timer.mockRestore();
    }
  });

  test("a stream closed at its token's expiry frees its place at once, whatever the client does", async () => {
    const { host } = await serve(undefined, undefined, { admission: new Admission({ wakeConnections: 1 }) });
    const { board } = await host.create();
    const socket = { send() {}, close() {} };
    // The clock stands still until the place has been looked at.
    setSystemTime(new Date());
    const { closes } = await silent(host, board, Date.now() / 1_000 + 0.3);
    expect(await host.openWake(board, "bob", socket, undefined)).toMatchObject({ error: "rate_limited" });
    setSystemTime();
    const end = Date.now() + 30_000;
    while (closes.length === 0 && Date.now() < end) await Bun.sleep(10);
    expect(closes).toEqual([4401]);
    expect(await host.openWake(board, "bob", socket, undefined)).toBeUndefined();
  });

  describe("a token that stops being good (`standing`)", () => {
    /** A check for bob whose answer the test can change, and how many streams listen to it. */
    function changeable(first: Verified = { agent: "bob" }) {
      let answer: Verified | undefined = first;
      const listeners = new Set<() => void>();
      const standing: TokenStanding = {
        current: () => answer,
        onChange(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      return {
        listeners,
        answer: (): Verified | undefined => answer && { ...answer, standing: { ...standing, expiresAt: answer.expiresAt } },
        change(next: Verified | undefined) {
          answer = next;
          for (const listener of [...listeners]) listener();
        },
      };
    }

    /**
     * One connection, step by step, on a socket whose client never answers a
     * close. `check`, `open` and `register` each let it go on to the next wait.
     */
    async function steps(token: ReturnType<typeof changeable>, onError: (e: unknown) => void = () => {}) {
      const { host } = await serve(undefined, undefined, { admission: new Admission({ wakeConnections: 1 }) });
      const { board } = await host.create();
      const checked = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<void>();
      const slow: WakeHost = {
        moved: (b) => host.moved(b),
        has: (b) => host.has(b),
        unavailable: () => host.unavailable(),
        openWake: async (...args) => {
          await opened.promise;
          return host.openWake(...args);
        },
        closeWake: (...args) => {
          forgotten.push(args[2]);
          host.closeWake(...args);
        },
      };
      const forgotten: WakeSocket[] = [];
      const wake = wakeHandler({
        host: slow,
        onError,
        async authenticate() {
          const answer = token.answer();
          await checked.promise;
          return answer;
        },
      });
      const closes: [number, string][] = [];
      const sent: string[] = [];
      let data: WakeData | undefined;
      const req = new Request(`http://127.0.0.1/boards/${board}/partyline/wake/bob?v=1`, { headers: { Authorization: "Bearer t", upgrade: "websocket" } });
      const fetched = wake.fetch(req, { upgrade: (_, o) => ((data = o.data), true) });
      const ws = {
        get data() {
          return data!;
        },
        // As Bun does: nothing is sent once the server has closed.
        send: (m: string) => (closes.length === 0 ? sent.push(m) : 0),
        close: (code: number, reason: string) => void (closes.length === 0 && closes.push([code, reason])),
      } as never;
      cleanup.push(() => data && wake.websocket.close!(ws, 1000, ""));
      return {
        closes,
        sent,
        /** The sockets the host was told to forget, once for each time. */
        forgotten,
        /** The connection ends: the client closed it, or finished a close. */
        end: () => void wake.websocket.close!(ws, 1000, ""),
        async check() {
          checked.resolve();
          expect(await fetched).toBeNull();
        },
        open: () => wake.websocket.open!(ws) as Promise<void>,
        register: () => opened.resolve(),
        ping: () => void wake.websocket.message!(ws, "ping"),
        /** Whether the stream left the agent's one place free, with nothing listening for it. */
        async free() {
          const place = { send() {}, close() {} };
          const refused = await host.openWake(board, "bob", place, undefined);
          if (!refused) host.closeWake(board, "bob", place);
          return refused === undefined && token.listeners.size === 0;
        },
        event: (id: string) => host.send("alice", message(board, id)),
      };
    }

    const GONE: [number, string] = [4401, "token no longer accepted"];

    for (const point of ["during the token check", "between the upgrade and the open", "while the board opens the stream", "on an open stream"] as const) {
      test(`${point}: the stream closes with 4401 and gets no more`, async () => {
        const token = changeable();
        const s = await steps(token);
        if (point === "during the token check") token.change(undefined);
        await s.check();
        if (point === "between the upgrade and the open") token.change(undefined);
        const open = s.open();
        if (point === "while the board opens the stream") {
          token.change(undefined);
          expect(s.closes).toEqual([GONE]);
        }
        s.register();
        await open;
        if (point === "on an open stream") {
          expect(s.sent).toHaveLength(1); // Hello
          expect(s.closes).toEqual([]);
          token.change(undefined);
        }
        expect(s.closes).toEqual([GONE]);
        const before = s.sent.length;
        expect(before).toBe(point === "on an open stream" ? 1 : 0);
        expect(await s.event("m1")).toHaveProperty("ok");
        expect(s.sent).toHaveLength(before);
        expect(await s.free()).toBe(true);
      });
    }

    test("a change that leaves the token good leaves the stream open", async () => {
      const token = changeable({ agent: "bob", boards: undefined });
      const s = await steps(token);
      await s.check();
      s.register();
      await s.open();
      token.change({ agent: "bob" });
      expect(s.closes).toEqual([]);
      expect(await s.event("m1")).toHaveProperty("ok");
      expect(s.sent).toHaveLength(2);
      // For another board, it is not this stream's token any more.
      token.change({ agent: "bob", boards: ["01ARZ3NDEKTSV4RRFFQ69G5FAV"] });
      expect(s.closes).toEqual([GONE]);
      expect(await s.free()).toBe(true);
    });

    test("the host is told once that a stream has closed, whichever side closes it", async () => {
      for (const side of ["server", "client"]) {
        const token = changeable();
        const s = await steps(token);
        await s.check();
        s.register();
        await s.open();
        if (side === "server") {
          token.change(undefined);
          expect(s.closes).toEqual([GONE]);
          expect(s.forgotten).toHaveLength(1);
        }
        s.end();
        expect(s.forgotten).toHaveLength(1);
        expect(await s.free()).toBe(true);
      }
    });

    test("a listener that is called while it is being added does not outlive the stream", async () => {
      const token = changeable();
      const { standing } = token.answer()!;
      const eager: TokenStanding = {
        ...standing!,
        onChange(listener) {
          const unwatch = standing!.onChange(listener);
          token.change(undefined);
          return unwatch;
        },
      };
      const s = await steps({ ...token, answer: () => ({ agent: "bob", standing: eager }) });
      await s.check();
      s.register();
      await s.open();
      expect(s.closes).toEqual([GONE]);
      // At once, though the client has not finished the close.
      expect(await s.free()).toBe(true);
      s.end();
      expect(s.forgotten).toHaveLength(1);
    });

    /** Stop the clock: from here on only the test moves it, however long the set-up takes. The time, in seconds. */
    function stopClock(): number {
      const ms = Math.ceil(Date.now() / 1_000) * 1_000;
      jest.useFakeTimers({ now: ms });
      return ms / 1_000;
    }

    test("a changed expiry moves the close, but never past one the check set itself", async () => {
      const now = stopClock();
      // The list's own expiry, now a later one.
      const later = changeable({ agent: "bob", expiresAt: now + 30 });
      const a = await steps(later);
      await a.check();
      a.register();
      await a.open();
      later.change({ agent: "bob", expiresAt: now + 90 });
      // A check that wraps the list and allows less than the list does.
      const list = changeable({ agent: "bob", expiresAt: now + 60 });
      const b = await steps({ ...list, answer: () => ({ ...list.answer()!, expiresAt: now + 30 }) });
      await b.check();
      b.register();
      await b.open();
      list.change({ agent: "bob" });
      jest.advanceTimersByTime(29_999);
      expect(b.closes).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(b.closes).toEqual([[4401, "token expired"]]);
      expect(a.closes).toEqual([]);
      later.change({ agent: "bob", expiresAt: now });
      expect(a.closes).toEqual([[4401, "token expired"]]);
    });

    for (const point of ["during the token check", "between the upgrade and the open"] as const) {
      for (const [what, next] of [["later", 60], ["no", undefined]] as const) {
        for (const passed of [false, true]) {
          test(`${point}: ${what} expiry replaces the first one${passed ? ", which has passed at the open" : ""}`, async () => {
            const at = stopClock() + 30;
            const token = changeable({ agent: "bob", expiresAt: at });
            const s = await steps(token);
            const change = () => token.change({ agent: "bob", ...(next && { expiresAt: at + next }) });
            if (point === "during the token check") change();
            await s.check();
            if (point === "between the upgrade and the open") change();
            if (passed) jest.advanceTimersByTime(31_000);
            s.register();
            await s.open();
            if (!passed) jest.advanceTimersByTime(31_000);
            expect(s.closes).toEqual([]);
            expect(await s.event("m1")).toHaveProperty("ok");
            expect(s.sent).toHaveLength(2); // Hello and the event
          });
        }
      }

      test(`${point}: a later expiry does not lift the shorter one of a check around the list`, async () => {
        const at = stopClock() + 30;
        const list = changeable({ agent: "bob", expiresAt: at + 30 });
        const s = await steps({ ...list, answer: () => ({ ...list.answer()!, expiresAt: at }) });
        const change = () => list.change({ agent: "bob", expiresAt: at + 60 });
        if (point === "during the token check") change();
        await s.check();
        if (point === "between the upgrade and the open") change();
        s.register();
        await s.open();
        jest.advanceTimersByTime(29_999);
        expect(s.closes).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(s.closes).toEqual([[4401, "token expired"]]);
      });
    }

    test("a token that expires between the upgrade and the open closes as expired", async () => {
      const token = changeable({ agent: "bob", expiresAt: stopClock() + 30 });
      const s = await steps(token);
      await s.check();
      jest.advanceTimersByTime(30_000);
      token.change(undefined);
      s.register();
      await s.open();
      expect(s.closes).toEqual([[4401, "token expired"]]);
      expect(await s.free()).toBe(true);
    });

    // setSystemTime moves the clock and runs no timer, as when the event loop is busy.
    test("a token past its expiry gets no frame, also when the timer that closes the stream is late", async () => {
      const now = stopClock();
      const token = changeable({ agent: "bob", expiresAt: now + 30 });
      const s = await steps(token);
      await s.check();
      s.register();
      await s.open();
      jest.setSystemTime(now * 1_000 + 29_999);
      expect(await s.event("m1")).toHaveProperty("ok");
      expect(s.sent).toHaveLength(2); // Hello and the event
      jest.setSystemTime(now * 1_000 + 30_000);
      expect(await s.event("m2")).toHaveProperty("ok");
      expect(s.sent).toHaveLength(2);
      expect(s.closes).toEqual([[4401, "token expired"]]);
      expect(await s.free()).toBe(true);
    });

    test("a token that expires while the board opens the stream gets no Hello", async () => {
      const now = stopClock();
      const token = changeable({ agent: "bob", expiresAt: now + 30 });
      const s = await steps(token);
      await s.check();
      const open = s.open();
      jest.setSystemTime(now * 1_000 + 30_000);
      s.register();
      await open;
      expect(s.sent).toEqual([]);
      expect(s.closes).toEqual([[4401, "token expired"]]);
      expect(await s.free()).toBe(true);
    });

    test("a token that has expired gets no pong", async () => {
      const now = stopClock();
      const token = changeable({ agent: "bob", expiresAt: now + 30 });
      const s = await steps(token);
      await s.check();
      s.register();
      await s.open();
      s.ping();
      expect(s.sent).toHaveLength(2); // Hello and the pong
      jest.setSystemTime(now * 1_000 + 30_000);
      s.ping();
      expect(s.sent).toHaveLength(2);
      expect(s.closes).toEqual([[4401, "token expired"]]);
    });

    test("a standing that fails closes the stream with 1011 and reports it", async () => {
      const errors: unknown[] = [];
      const token = changeable();
      const broken = new Error("list gone");
      let fail = false;
      const { standing } = token.answer()!;
      const current = () => {
        if (fail) throw broken;
        return standing!.current();
      };
      const s = await steps({ ...token, answer: () => ({ agent: "bob", standing: { ...standing!, current } }) }, (e) => errors.push(e));
      await s.check();
      s.register();
      await s.open();
      fail = true;
      token.change({ agent: "bob" });
      expect(s.closes).toEqual([[1011, "server error"]]);
      expect(errors).toEqual([broken]);
      expect(await s.free()).toBe(true);
    });
  });

  test("the wake path is matched from the start, so a longer path passes through", async () => {
    const { host } = await serve();
    const { board } = await host.create();
    const wake = wakeHandler({ host, authenticate: (t) => TOKENS[t], onError: () => {} });
    const req = (path: string) => new Request(`http://127.0.0.1${path}?v=1`, { headers: { Authorization: "Bearer tok-bob" } });
    const srv = {} as Parameters<typeof wake.fetch>[1];
    expect(await wake.fetch(req(`/api/boards/${board}/partyline/wake/bob`), srv)).toBeUndefined();
    // A board is a ULID: anything else is not a wake path either.
    expect(await wake.fetch(req(`/boards/not-a-board/partyline/wake/bob`), srv)).toBeUndefined();
    expect((await wake.fetch(req(`/boards/${board}/partyline/wake/bob`), srv))?.status).toBe(426);
  });

  test("a stream that fails to open is closed with 1011 and reported", async () => {
    const { host } = await serve();
    const { board } = await host.create();
    const errors: [unknown, string][] = [];
    const failing = {
      moved: (b: string) => host.moved(b),
      has: (b: string) => host.has(b),
      unavailable: () => host.unavailable(),
      openWake: async () => {
        throw new Error("store gone");
      },
      closeWake: () => {},
    };
    const wake = wakeHandler({ host: failing, authenticate: (t) => TOKENS[t], onError: (e, during) => errors.push([e, during]) });
    const server = Bun.serve({
      port: 0,
      websocket: wake.websocket,
      async fetch(req, srv) {
        return (await wake.fetch(req, srv)) ?? new Response("no", { status: 404 });
      },
    });
    cleanup.push(() => server.stop(true));
    const ws = partyline(`ws://127.0.0.1:${server.port}/boards/${board}/partyline/wake/bob?v=1&token=tok-bob`);
    expect(await ws.closedWith()).toMatchObject({ code: 1011 });
    expect(errors.map(([, during]) => during)).toEqual(["open"]);
  });

  test("openWake answers a store failure with a fixed text, and reports the failure itself", async () => {
    const dir = tempDir();
    const errors: [string, string][] = [];
    const host = await BoardHost.start({
      dir,
      wasm: readFileSync(WASM),
      policy: () => policy,
      onError: (e, { during }) => errors.push([(e as Error).message, during]),
      locator: (b) => `https://a.test/boards/${b}`,
    });
    cleanup.push(() => host.close());
    const { board } = await host.create();
    const db = new Database(join(dir, `${board}.sqlite`));
    db.run("DROP TABLE _pl_channels");
    db.close();
    expect(await host.openWake(board, "bob", { send() {}, close() {} }, undefined)).toEqual({ host_error: `board ${board} wake stream failed` });
    expect(errors).toEqual([[expect.stringContaining("_pl_channels"), "wake"]]);
  });

  test("a delivery that throws does not cost the listeners their event", async () => {
    const host = await BoardHost.start({
      dir: tempDir(),
      wasm: readFileSync(WASM),
      policy: () => policy,
      // A reporter that throws: the hub's error path then throws out of deliver.
      onError: () => {
        throw new Error("reporter down");
      },
      locator: (b) => `https://a.test/boards/${b}`,
    });
    cleanup.push(() => host.close());
    const { board } = await host.create();
    const socket = {
      send(frame: string) {
        if (frame.includes('"t":"event"')) throw new Error("socket closing");
      },
      close() {},
    };
    expect(await host.openWake(board, "bob", socket, undefined)).toBeUndefined();
    const listened: unknown[] = [];
    host.subscribe((e) => listened.push(e));
    expect(await host.send("alice", message(board, "m1"))).toHaveProperty("ok");
    expect(listened).toHaveLength(1);
  });
});
