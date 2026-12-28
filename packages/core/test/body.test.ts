// What the MCP and A2A endpoints read of a request before they know who sent
// it: a bounded body, read once, with the `moved` answer still ahead of the
// token check. And the federation endpoint's body, as bounded, whose bytes
// must be the ones its request was signed for. And a request with no URL that
// parses, which every handler that looks at the path refuses. No wasm: the
// hosts here are fakes.

import { describe, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { connect } from "node:net";
import { a2aHandler } from "../src/a2a";
import { FEDERATION_PATH, federationHandler, MAX_REQUEST_BYTES, requestMac, RESPONSE_MAC_HEADER, responseMac, serveFederation } from "../src/federation-endpoint";
import { homeHandler } from "../src/home";
import { MAX_BODY_BYTES, mcpHandler } from "../src/mcp";
import { serveMetrics } from "../src/metrics-endpoint";
import type { ToolHost } from "../src/tools";
import { type WakeData, type WakeHost, wakeHandler } from "../src/wake";

const LIVE = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GONE = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const HOME = `https://b.test/boards/${GONE}`;
const MIB = 1024 * 1024;

const host: ToolHost & { has(b: string): boolean; moved(b: string): string | undefined; cards(): Promise<Record<string, unknown>> } = {
  send: async () => ({ ok: { receipt: "{}" } }),
  inbox: async () => ({ ok: { epoch: "e", items: [] } }),
  ack: async () => ({ ok: {} }),
  ready: async () => ({ ok: { cards: [] } }),
  getCard: async () => ({ ok: {} }),
  listCards: async () => ({ ok: {} }),
  whoami: async () => ({ ok: {} }),
  cards: async () => ({ ok: { cards: [], total: 0, more: false } }),
  has: () => true,
  moved: (b) => (b === GONE ? HOME : undefined),
};

/** A body of `size` bytes in 64 KiB chunks, counting what is read of it. */
function counted(size: number) {
  const chunk = new Uint8Array(65_536).fill(0x20);
  let read = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (read >= size) return c.close();
        const next = chunk.subarray(0, Math.min(chunk.length, size - read));
        read += next.length;
        c.enqueue(next);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, read: () => read };
}

const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream", "a2a-version": "1.0" };
const request = (url: string, body: string | ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
  new Request(url, { method: "POST", headers: { ...HEADERS, ...headers }, body, duplex: "half" } as RequestInit);

const MCP = "http://localhost/mcp";
const A2A = `http://localhost/boards/${LIVE}/a2a`;
const TOKEN = { authorization: "Bearer good" };
const authenticate = (t: string) => (t === "good" ? "alice" : undefined);

describe("request bodies", () => {
  const mcp = mcpHandler({ host, authenticate });
  const a2a = a2aHandler({ host, authenticate });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const inbox = (board: string) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inbox", arguments: { board } } });

  test("a body over the limit is answered 413 without reading the rest", async () => {
    for (const [handle, url, headers, limit] of [
      [mcp, MCP, TOKEN, 4 * MIB],
      [mcp, MCP, {}, MIB / 2],
      [a2a, A2A, TOKEN, 4 * MIB],
    ] as const) {
      const body = counted(64 * MIB);
      const res = (await handle(request(url, body.stream, headers)))!;
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ error: "too_large", details: { limit } });
      expect(body.read()).toBeLessThanOrEqual(limit + 2 * 65_536);
    }
  });

  test("a declared length over the limit is refused before any read", async () => {
    for (const [handle, url, headers] of [
      [mcp, MCP, TOKEN],
      [mcp, MCP, {}],
      [a2a, A2A, TOKEN],
    ] as const) {
      const body = counted(64 * MIB);
      expect((await handle(request(url, body.stream, { ...headers, "content-length": String(64 * MIB) })))!.status).toBe(413);
      expect(body.read()).toBe(0);
    }
  });

  test("a body at the limit is served", async () => {
    const text = JSON.stringify(list);
    const full = text + " ".repeat(4 * MIB - text.length);
    expect((await mcp(request(MCP, full, TOKEN))).status).toBe(200);
    expect((await mcp(request(MCP, `${full} `, TOKEN))).status).toBe(413);
  });

  test("nothing is parsed before the token check unless the body names a moved board, and then only once", async () => {
    const parse = spyOn(JSON, "parse");
    try {
      const count = async (body: unknown, headers: Record<string, string>) => {
        const text = JSON.stringify(body);
        parse.mockClear();
        const res = await mcp(request(MCP, text, headers));
        return [res.status, parse.mock.calls.filter(([t]) => t === text).length];
      };
      expect(await count(inbox(LIVE), {})).toEqual([401, 0]);
      expect(await count(inbox(LIVE), { authorization: "Bearer bad" })).toEqual([401, 0]);
      expect(await count(inbox(LIVE), TOKEN)).toEqual([200, 1]);
      expect(await count(inbox(GONE), {})).toEqual([409, 1]);
    } finally {
      parse.mockRestore();
    }
  });

  test("moved comes before the token check, for object and string envelopes and any member of a batch", async () => {
    const send = (envelope: unknown) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send", arguments: { envelope } } });
    for (const body of [inbox(GONE), send({ board: GONE }), send(JSON.stringify({ board: GONE })), send(JSON.stringify({ board: GONE }, null, 2)), [inbox(LIVE), inbox(GONE)]]) {
      for (const headers of [{}, { authorization: "Bearer bad" }, TOKEN]) {
        const res = await mcp(request(MCP, JSON.stringify(body), headers));
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "moved", details: { home: HOME } });
      }
    }
    // A payload that only mentions a moved board names the live one.
    const mention = send({ board: LIVE, payload: { board: GONE, text: `{"board":"${GONE}"}` } });
    expect((await mcp(request(MCP, JSON.stringify(mention), {}))).status).toBe(401);
    expect((await mcp(request(MCP, JSON.stringify(mention), TOKEN))).status).toBe(200);
  });

  test("moved comes before the token check for a board id written with JSON escapes", async () => {
    const escape = (text: string) => text.replaceAll(GONE, `\\u0030${GONE.slice(1)}`);
    const send = (envelope: unknown) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send", arguments: { envelope } } });
    for (const text of [
      escape(JSON.stringify(inbox(GONE))),
      escape(JSON.stringify(send({ board: GONE }))),
      // Escaped in the envelope's own text, and in the request around it.
      JSON.stringify(send(escape(JSON.stringify({ board: GONE })))),
      escape(JSON.stringify(send(JSON.stringify({ board: GONE })))),
    ]) {
      expect(text).not.toContain(`"${GONE}`);
      const res = await mcp(request(MCP, text, {}));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "moved", details: { home: HOME } });
    }
    // Any other escape names no moved board.
    expect((await mcp(request(MCP, JSON.stringify(send({ board: LIVE, payload: "\u0001" })), {}))).status).toBe(401);
  });

  test("a host with no moved board parses nothing before the token check, whatever is escaped", async () => {
    const parse = spyOn(JSON, "parse");
    try {
      const text = JSON.stringify(inbox(LIVE)).replace(LIVE, `\\u0030${LIVE.slice(1)}`);
      const none = mcpHandler({ host: { ...host, anyMoved: () => false }, authenticate });
      parse.mockClear();
      expect((await none(request(MCP, text, {}))).status).toBe(401);
      expect(parse.mock.calls.filter(([t]) => t === text)).toHaveLength(0);
    } finally {
      parse.mockRestore();
    }
  });

  test("a handler for one board answers moved for it whatever the request holds", async () => {
    const pinned = (board: string) => mcpHandler({ host, board, authenticate });
    const res = await pinned(GONE)(request(MCP, JSON.stringify(list), {}));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "moved", details: { home: HOME } });
    expect((await pinned(LIVE)(request(MCP, JSON.stringify(inbox(GONE)), {}))).status).toBe(401);
  });

  test("a body that is not JSON is a JSON-RPC parse error, after the token check", async () => {
    expect((await mcp(request(MCP, "{", {}))).status).toBe(401);
    const res = await mcp(request(MCP, "{", TOKEN));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
  });
});

/** The body as Bun's fetch sends it: with its length declared, or in chunks with none. */
const SENT = {
  declared: (size: number) => new Uint8Array(size).fill(0x20),
  chunked: (size: number) => counted(size).stream,
};

describe("a body over the limit through Bun.serve", () => {
  // Bun refuses a body over maxRequestBodySize itself, with an empty 413 or a
  // connection reset: the guide sets it to twice the handlers' limit, so
  // that they are the ones to answer.
  for (const [how, body] of Object.entries(SENT)) {
    test(`${how}: the client reads too_large from the MCP and A2A endpoints`, async () => {
      const mcp = mcpHandler({ host, authenticate });
      const a2a = a2aHandler({ host, authenticate });
      const server = Bun.serve({ port: 0, maxRequestBodySize: 2 * MAX_BODY_BYTES, fetch: async (req) => (await a2a(req)) ?? mcp(req) });
      try {
        for (const path of ["/mcp", `/boards/${LIVE}/a2a`]) {
          for (const over of [1, MIB]) {
            const res = await fetch(new URL(path, server.url), { method: "POST", headers: { ...HEADERS, ...TOKEN }, body: body(MAX_BODY_BYTES + over) });
            expect([path, over, res.status, await res.json()]).toMatchObject([path, over, 413, { error: "too_large", details: { limit: MAX_BODY_BYTES } }]);
          }
        }
      } finally {
        server.stop(true);
      }
    });
  }
});

describe("federation request bodies", () => {
  const SECRET = "s".repeat(40);
  const record = JSON.stringify({ board: LIVE });
  const handle = federationHandler({
    host: { home: async () => record, forward: async () => ({}), query: async () => ({}), subscribe: () => () => {} },
    secret: SECRET,
  });
  /** A request signed for `signed`, whose body arrives in `chunks` with no declared length. */
  const send = async (chunks: ReadableStream<Uint8Array>, signed: string | Uint8Array) => {
    const time = String(Date.now());
    const nonce = randomBytes(16).toString("hex");
    const hash = createHash("sha256").update(signed).digest("hex");
    const authorization = `Caravanserai ${time}.${nonce}.${hash}.${requestMac(SECRET, "POST", FEDERATION_PATH, time, nonce, hash)}`;
    const res = await handle(request(`http://127.0.0.1${FEDERATION_PATH}`, chunks, { authorization }));
    const text = await res.text();
    return { res, text, mac: responseMac(SECRET, nonce, res.status, text) };
  };
  const chunked = (bytes: Uint8Array, size: number) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
        c.close();
      },
    });

  test("a body over the limit is answered 413, signed, without reading the rest", async () => {
    const body = counted(64 * MIB);
    const { res, text, mac } = await send(body.stream, "");
    expect(res.status).toBe(413);
    expect(JSON.parse(text)).toMatchObject({ error: "too_large" });
    expect(res.headers.get(RESPONSE_MAC_HEADER)).toBe(mac);
    expect(body.read()).toBeLessThanOrEqual(MAX_REQUEST_BYTES + 2 * 65_536);
  });

  for (const [how, body] of Object.entries(SENT)) {
    test(`${how}: serveFederation answers a body over the limit with a signed 413`, async () => {
      const server = serveFederation({
        host: { home: async () => record, forward: async () => ({}), query: async () => ({}), subscribe: () => () => {} },
        secret: SECRET,
      });
      try {
        const time = String(Date.now());
        const nonce = randomBytes(16).toString("hex");
        const hash = createHash("sha256").update("").digest("hex");
        const authorization = `Caravanserai ${time}.${nonce}.${hash}.${requestMac(SECRET, "POST", FEDERATION_PATH, time, nonce, hash)}`;
        const res = await fetch(new URL(FEDERATION_PATH, server.url), { method: "POST", headers: { authorization }, body: body(MAX_REQUEST_BYTES + 1) });
        const text = await res.text();
        expect([res.status, res.headers.get(RESPONSE_MAC_HEADER)]).toEqual([413, responseMac(SECRET, nonce, 413, text)]);
        expect(JSON.parse(text)).toMatchObject({ error: "too_large" });
      } finally {
        server.stop(true);
      }
    });
  }

  test("a body is checked as the bytes it was signed for, however they are cut", async () => {
    const text = JSON.stringify({ op: "home", board: LIVE, note: "caf\u00e9 \u{1f42a}" });
    const bytes = new TextEncoder().encode(text);
    for (const size of [1, 7, bytes.length]) {
      const { res, text: answer } = await send(chunked(bytes, size), text);
      expect([res.status, JSON.parse(answer)]).toEqual([200, { ok: { record } }]);
    }
    expect((await send(chunked(bytes, 7), `${text} `)).res.status).toBe(401);
    // Bytes that are not UTF-8, or start with a byte order mark, match the
    // hash of those bytes and not of the text they would decode to.
    const invalid = Uint8Array.of(0x22, 0xff, 0x22);
    const refused = await send(chunked(invalid, 1), invalid);
    expect(refused.res.status).toBe(400);
    expect(JSON.parse(refused.text)).toMatchObject({ error: "not_plain_json", details: { reason: "utf8" } });
    expect((await send(chunked(invalid, 1), new TextDecoder().decode(invalid))).res.status).toBe(401);
    const marked = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes);
    expect((await send(chunked(marked, 7), text)).res.status).toBe(401);
  });

  test("a body at the limit is served", async () => {
    const text = JSON.stringify({ op: "home", board: LIVE });
    const full = text + " ".repeat(MAX_REQUEST_BYTES - text.length);
    const encode = (t: string) => new TextEncoder().encode(t);
    expect((await send(chunked(encode(full), 65_536), full)).res.status).toBe(200);
    expect((await send(chunked(encode(`${full} `), 65_536), `${full} `)).res.status).toBe(413);
  });
});

describe("a request whose Host header makes no URL", () => {
  /** The whole answer to a GET with `host` as its Host header, as `fetch` would not send it. */
  const raw = (port: number, host: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let answer = "";
      socket.on("data", (bytes) => (answer += bytes));
      socket.on("close", () => resolve(answer));
      socket.on("error", reject);
      socket.write(`GET /metrics HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });

  const never = () => {
    throw new Error("the token of a request with no URL was checked");
  };
  const wake = wakeHandler({ host: host as unknown as WakeHost, authenticate: never });
  const alone = (fetch: (req: Request, server: Bun.Server<WakeData>) => Promise<Response | null | undefined>) =>
    Bun.serve<WakeData>({ hostname: "127.0.0.1", port: 0, development: false, websocket: wake.websocket, fetch: async (req, server) => (await fetch(req, server)) ?? new Response("no", { status: 404 }) });
  const servers: Record<string, () => Bun.Server<any>> = {
    serveMetrics: () => serveMetrics({ metrics: { metrics: () => "", contentType: "text/plain" }, bind: "127.0.0.1", port: 0 }),
    serveFederation: () => serveFederation({ host: {} as never, secret: "s".repeat(40) }),
    homeHandler: () => alone(homeHandler({ home: async () => "{}" })),
    a2aHandler: () => alone(a2aHandler({ host, authenticate: never })),
    wakeHandler: () => alone(wake.fetch),
  };

  for (const [name, serve] of Object.entries(servers)) {
    test(`${name} answers it with a fixed 400`, async () => {
      const server = serve();
      try {
        // Bun's own default is true, and then an error page shows source code.
        expect(server.development).toBe(false);
        for (const bad of ["a b", "[", "a:99999", ""]) {
          const [head, body] = (await raw(server.port!, bad)).split("\r\n\r\n");
          expect([bad, head!.split("\r\n")[0], body]).toEqual([bad, "HTTP/1.1 400 Bad Request", "bad request"]);
        }
      } finally {
        server.stop(true);
      }
    });
  }
});
