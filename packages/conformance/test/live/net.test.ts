// The network guard of the live run (src/live/net.ts), against small servers
// that break the rules.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Net, type NetLimits } from "../../src/live/net";
import { Failed, NotChecked } from "../../src/live/outcome";

// The usual 5 s are too few on a busy machine.
setDefaultTimeout(60_000);

const open: { server?: Server; net?: Net }[] = [];
afterEach(() => {
  for (const { server, net } of open.splice(0)) {
    net?.close();
    server?.close();
    server?.closeAllConnections();
  }
});

/** A server on this machine, and every request it got as `METHOD path body`. */
async function serve(listener: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{ url: URL; got: string[]; server: Server }> {
  const got: string[] = [];
  const answer: RequestListener = (req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push(`${req.method} ${req.url} ${body}`);
      listener(req, res, body);
    });
  };
  const server = createServer(answer);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  open.push({ server });
  return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), got, server };
}

function guard(url: URL, limits: Partial<NetLimits> = {}): Net {
  const net = new Net([url.origin], limits);
  open.push({ net });
  return net;
}

const ASK = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "whoami", arguments: {} } });
const NO_ID = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
const ANSWER = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } });
const json = (res: ServerResponse, text: string) => res.writeHead(200, { "content-type": "application/json" }).end(text);
const stream = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" });

/** What the promise ends with, which must be an error. */
const error = (p: Promise<unknown>): Promise<unknown> => p.then((r) => Promise.reject(new Error(`it ended well: ${JSON.stringify(r)}`)), (e) => e);
/** Write `chunk` until the client has gone. */
const forever = (res: ServerResponse, chunk: Buffer, ms = 0) => {
  const more = () => {
    if (res.destroyed) return;
    if (ms > 0) return void res.write(chunk, () => setTimeout(more, ms));
    if (res.write(chunk)) setImmediate(more);
    else res.once("drain", more);
  };
  more();
};

test("JSON and an event stream give the same answer, and the stream is let go", async () => {
  let gone = false;
  const { url } = await serve((req, res) => {
    if (req.url === "/json") return void json(res, ANSWER);
    stream(res).write(`: hi\r\nretry: 3600000\r\n\r\nid: 1\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\nevent: message\ndata: {"jsonrpc":"2.0",\ndata: "id":7,"result":{"ok":true}}\n\n`);
    res.on("close", () => (gone = true));
  });
  const net = guard(url);
  for (const path of ["/json", "/stream"]) {
    const res = await net.fetch(new URL(path, url), { method: "POST", body: ASK });
    expect([res.status, res.headers.get("content-type"), await res.json()]).toEqual([200, "application/json", JSON.parse(ANSWER)]);
  }
  for (let i = 0; i < 100 && !gone; i++) await Bun.sleep(20);
  expect(gone).toBe(true);
});

test("a line end of an event stream may be split between two chunks", async () => {
  const { url } = await serve((_req, res) => {
    stream(res).write("data: {\"jsonrpc\":\"2.0\",\r");
    setTimeout(() => res.write("\ndata: \"id\":7,\"result\":{}}\r"), 20);
    setTimeout(() => res.write("\n\r"), 40);
  });
  expect(await (await guard(url, { callMs: 5_000 }).fetch(url, { method: "POST", body: ASK })).json()).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
});

test("a redirect is not followed, and the second address gets no request", async () => {
  const second = await serve((_req, res) => json(res, ANSWER));
  for (const status of [301, 302, 303, 307, 308]) {
    const first = await serve((_req, res) => res.writeHead(status, { location: second.url.href }).end());
    // Inside one origin too, which the SDK would follow on its own.
    const inside = await serve((_req, res) => res.writeHead(status, { location: "/other" }).end());
    for (const { url, got } of [first, inside]) {
      const e = await error(guard(url).fetch(url, { method: "POST", body: ASK, headers: { authorization: "Bearer t" } }));
      expect(e).toBeInstanceOf(Failed);
      expect(String(e)).toContain(`HTTP ${status}`);
      expect(got).toHaveLength(1);
    }
  }
  expect(second.got).toEqual([]);
});

test("stops reading after 4 MiB, also with gzip and with an event stream", async () => {
  const chunk = Buffer.alloc(1 << 20, 0x20);
  // 64 MiB of spaces in about 64 KiB.
  const bomb = gzipSync(Buffer.alloc(64 << 20, 0x20));
  const { url } = await serve((req, res) => {
    if (req.url === "/gzip") return void res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(bomb);
    if (req.url === "/stream") stream(res);
    else res.writeHead(200, { "content-type": "application/json" });
    forever(res, chunk);
  });
  for (const path of ["/json", "/gzip", "/stream"]) {
    const e = await error(guard(url).fetch(new URL(path, url), { method: "POST", body: ASK }));
    expect(e).toBeInstanceOf(Failed);
    expect(String(e)).toContain("over 4194304 bytes");
  }
});

test("the answers of a whole run have a limit together", async () => {
  const { url } = await serve((_req, res) => json(res, ANSWER));
  const net = guard(url, { runBytes: 3 * ANSWER.length + 1 });
  const ask = () => net.fetch(url, { method: "POST", body: ASK });
  for (let i = 0; i < 3; i++) await ask();
  expect(await error(ask())).toMatchObject({ kind: "not_reached", message: `the server sent more than ${3 * ANSWER.length + 1} bytes in all` });
  // The cleanup may still send.
  net.restart();
  expect((await ask()).status).toBe(200);
});

test("a server that never answers is given up in time, and so is one that sends a byte now and then", async () => {
  const { url, got } = await serve((req, res) => {
    if (req.url === "/silent") return;
    stream(res);
    forever(res, Buffer.from(" "), 20);
  });
  for (const path of ["/silent", "/drip"]) {
    const start = performance.now();
    const e = await error(guard(url, { callMs: 300 }).fetch(new URL(path, url), { method: "POST", body: ASK }));
    expect(e).toBeInstanceOf(NotChecked);
    expect(e).toMatchObject({ kind: "not_reached", message: "no answer in 0.3 s" });
    expect(performance.now() - start).toBeLessThan(10_000);
  }
  // A timeout is not repeated.
  expect(got).toHaveLength(2);
});

test("a call that asks to be held gets that time on top", async () => {
  const { url } = await serve((_req, res) => void setTimeout(() => json(res, ANSWER), 600));
  const held = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "inbox", arguments: { wait_ms: 3_000 } } });
  const net = guard(url, { callMs: 200 });
  expect((await net.fetch(url, { method: "POST", body: held })).status).toBe(200);
  expect(await error(net.fetch(url, { method: "POST", body: ASK }))).toMatchObject({ kind: "not_reached" });
});

test("no GET leaves the process", async () => {
  const { url, got } = await serve((_req, res) => json(res, ANSWER));
  expect((await guard(url).fetch(url, { method: "GET" })).status).toBe(405);
  expect((await guard(url).fetch(url)).status).toBe(405);
  expect(got).toEqual([]);
});

/** The answer to the request `body`. */
const answerTo = (body: string) => JSON.stringify({ ...JSON.parse(ANSWER), id: JSON.parse(body).id });
/** The IDs of the requests in `got`, whose bodies must otherwise all be `body`. */
const idsOf = (got: string[], body: string): unknown[] =>
  got.map((line) => {
    const text = line.slice(line.indexOf("{"));
    const { id } = JSON.parse(text);
    expect(text.replace(JSON.stringify(id), JSON.stringify(JSON.parse(body).id))).toBe(body);
    return id;
  });

test("a stream that ends before the answer is no failure, and the call is sent once more", async () => {
  let n = 0;
  const { url, got } = await serve((req, res, body) => {
    if (req.url === "/once" && ++n > 1) return void json(res, answerTo(body));
    stream(res).end("id: 1\nretry: 3600000\ndata:\n\n");
  });
  const net = guard(url);
  expect(await (await net.fetch(new URL("/once", url), { method: "POST", body: ASK })).json()).toEqual(JSON.parse(ANSWER));
  expect(idsOf(got.splice(0), ASK)).toEqual([7, expect.any(String)]);
  const e = await error(net.fetch(url, { method: "POST", body: ASK }));
  expect(e).toBeInstanceOf(NotChecked);
  expect(e).toMatchObject({ kind: "not_reached", message: "the event stream ended without the answer to the call, twice" });
  expect(got).toHaveLength(2);
});

test("the answer to another call fails the call, and so does one that is not JSON", async () => {
  const { url, got } = await serve((req, res) => {
    if (req.url === "/unread") return void json(res, NO_ID);
    if (req.url === "/other") return void json(res, ANSWER.replace("7", "8"));
    if (req.url === "/text") return void res.writeHead(200, { "content-type": "text/plain" }).end(ANSWER);
    if (req.url === "/untyped") return void res.writeHead(200).end("ok");
    json(res, "{");
  });
  const net = guard(url);
  for (const [path, why] of [["/other", "is not the answer to the call"], ["/unread", "is not the answer to the call"], ["/broken", "is not JSON"], ["/text", "is not JSON, but text/plain"], ["/untyped", "is not JSON"]] as const) {
    const e = await error(net.fetch(new URL(path, url), { method: "POST", body: ASK }));
    expect(e).toBeInstanceOf(Failed);
    expect(String(e)).toContain(why);
  }
  expect(got).toHaveLength(5);
  // The caller of `post` reads the text as JSON.
  for (const path of ["/text", "/untyped"]) expect(await error(net.post(new URL(path, url), ASK, {}))).toBeInstanceOf(Failed);
  // For bytes that the server may not be able to read, an error without an ID is an answer.
  expect((await net.post(new URL("/unread", url), ASK, {})).text).toBe(NO_ID);
});

test("a request whose connection is lost is sent once more", async () => {
  let n = 0;
  const { url, got } = await serve((req, res, body) => (++n % 2 === 1 ? void req.socket.destroy() : void json(res, answerTo(body))));
  const net = guard(url);
  expect(await (await net.fetch(url, { method: "POST", body: ASK })).json()).toEqual(JSON.parse(ANSWER));
  // Text that would not come back from a parser as it is.
  const raw = String.raw`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"arguments":{"n":-0,"m":1.0e2,"t":"\ud800","t":"x"}}}`;
  expect(JSON.parse((await net.post(url, raw, {})).text)).toEqual(JSON.parse(ANSWER));
  const ids = [...idsOf(got.slice(0, 2), ASK), ...idsOf(got.slice(2), raw)];
  expect(ids).toEqual([7, expect.any(String), 7, expect.any(String)]);
  expect(ids[1]).not.toBe(ids[3]);
  // A message without an ID stays as it is.
  const told = '{"jsonrpc":"2.0","method":"notifications/initialized"}';
  await net.fetch(url, { method: "POST", body: told });
  expect(got.slice(4)).toEqual([`POST /mcp ${told}`, `POST /mcp ${told}`]);
});

test("no request ID is used twice, as a server may refuse one that it knows", async () => {
  const used = new Set<string>();
  let n = 0;
  const { url } = await serve((req, res, body) => {
    const { id } = JSON.parse(body);
    if (used.has(id)) return void res.writeHead(400).end("request ID already used");
    used.add(id);
    // First the stream ends early, and then the connection is lost.
    if (++n === 1) return void stream(res).end();
    if (n === 2) return void req.socket.destroy();
    json(res, answerTo(body));
  });
  expect(await (await guard(url).fetch(url, { method: "POST", body: ASK })).json()).toEqual(JSON.parse(ANSWER));
});

test("three network errors in a row end the run, and an answer in between starts the count again", async () => {
  let lose = true;
  const { url, got } = await serve((req, res) => (lose ? void req.socket.destroy() : void json(res, ANSWER)));
  const net = guard(url);
  const ask = () => net.fetch(url, { method: "POST", body: ASK });
  expect(await error(ask())).toMatchObject({ kind: "not_reached" });
  expect(net.stopped).toBeUndefined();
  lose = false;
  await ask();
  lose = true;
  await error(ask());
  await error(ask());
  expect(net.stopped).toContain("three times in a row");
  expect(got).toHaveLength(6);
  // Nothing more goes out.
  expect(await error(ask())).toMatchObject({ kind: "not_reached", message: net.stopped! });
  expect(got).toHaveLength(6);
});

test("timeouts count as network errors", async () => {
  const { url } = await serve(() => {});
  const net = guard(url, { callMs: 50 });
  for (let i = 0; i < 3; i++) await error(net.fetch(url, { method: "POST", body: ASK }));
  expect(net.stopped).toContain("three times in a row");
});

/** Whether the Node of this machine can take a proxy from the environment: 22.21 and 24.0 can. */
const nodeTakesProxy = Bun.which("node") !== null && Bun.semver.satisfies(Bun.spawnSync(["node", "-p", "process.versions.node"]).stdout.toString().trim(), "^22.21.0 || >=24.0.0");

for (const runtime of ["bun", "node"]) test.skipIf(runtime === "node" && !nodeTakesProxy)(`a request to this machine does not go to the proxy that the environment names: ${runtime}`, async () => {
  // The proxy gets each request with its token, if there is one.
  const proxy = await serve((_req, res) => json(res, ANSWER));
  proxy.server.on("connect", (req, socket) => {
    proxy.got.push(`CONNECT ${req.url}`);
    socket.destroy();
  });
  const { url, got, server } = await serve((_req, res) => json(res, ANSWER));
  server.on("upgrade", (req, socket) => {
    got.push(`WebSocket ${req.url}`);
    socket.destroy();
  });
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-net-"));
  try {
    const { outputs } = await Bun.build({ entrypoints: [join(import.meta.dir, "../../src/live/net.ts")], target: "node" });
    writeFileSync(join(dir, "net.mjs"), await outputs[0]!.text());
    writeFileSync(join(dir, "ask.mjs"), `import { Net } from "./net.mjs";
      const url = new URL(${JSON.stringify(url.href)});
      const net = new Net([url.origin]);
      const { status } = await net.post(url, ${JSON.stringify(ASK)}, { authorization: "Bearer t" });
      const stream = net.stream(url, { authorization: "Bearer t" });
      await stream.next(5_000);
      process.exit(status === 200 && process.env.NO_PROXY.startsWith("other.example") ? 0 : 1);`);
    const at = proxy.url.origin;
    // A runtime may look at the environment when it starts.
    const child = Bun.spawn([runtime === "bun" ? process.execPath : "node", join(dir, "ask.mjs")], { env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: at, http_proxy: at, NO_PROXY: "other.example", no_proxy: "other.example" }, stderr: "inherit" });
    const code = await child.exited;
    expect(proxy.got).toEqual([]);
    expect(code).toBe(0);
    expect(got).toEqual([`POST /mcp ${ASK}`, "WebSocket /mcp"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only an address on this machine changes the hosts that need no proxy", () => {
  const names = ["NO_PROXY", "no_proxy"] as const;
  const before = names.map((name) => process.env[name]);
  const set = (value: string | undefined) => {
    for (const name of names) if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const after = (value: string | undefined, origin: string) => {
    set(value);
    new Net([origin]);
    return process.env.no_proxy;
  };
  try {
    expect(after("a.example", "https://board.example")).toBe("a.example");
    expect(after(undefined, "https://board.example")).toBeUndefined();
    const own = "127.0.0.1,[::1],localhost";
    expect(after(undefined, "http://127.0.0.1:8787")).toBe(own);
    expect(after("a.example b.example", "http://[::1]:8787")).toBe(`a.example b.example,${own}`);
    expect(process.env.NO_PROXY).toBe(process.env.no_proxy);
    // Twice changes nothing, and neither does one for every host.
    for (const all of [own, "*"]) expect(after(all, "http://localhost:8787")).toBe(all);
    // Not every Node takes that one with a space beside it, as `set NO_PROXY=* && ...` of cmd.exe gives it.
    for (const all of ["* ", " *"]) expect(after(all, "http://localhost:8787")).toBe("*");
  } finally {
    for (const [i, name] of names.entries()) if (before[i] === undefined) delete process.env[name];
    else process.env[name] = before[i];
  }
});

test("an address that the operator did not give gets no request", async () => {
  const { url } = await serve((_req, res) => json(res, ANSWER));
  const other = await serve((_req, res) => json(res, ANSWER));
  expect(await error(guard(url).fetch(other.url, { method: "POST", body: ASK }))).toBeInstanceOf(Error);
  expect(await error(guard(url).get(other.url))).toBeInstanceOf(Error);
  expect(other.got).toEqual([]);
});

test("the end of the run ends what is open, and the cleanup after it can still send", async () => {
  const { url } = await serve((req, res) => {
    if (req.url === "/held") return void stream(res).write(": hi\n\n");
    json(res, ANSWER);
  });
  const net = guard(url);
  const held = error(net.fetch(new URL("/held", url), { method: "POST", body: ASK }));
  const slept = error(net.sleep(60_000));
  await Bun.sleep(50);
  net.stop("stopped by the user");
  expect(await held).toMatchObject({ kind: "not_reached", message: "stopped by the user" });
  expect(await slept).toMatchObject({ kind: "not_reached" });
  expect(await error(net.fetch(url, { method: "POST", body: ASK }))).toMatchObject({ message: "stopped by the user" });
  net.restart();
  expect((await net.fetch(url, { method: "POST", body: ASK })).status).toBe(200);
  net.close();
  expect(await error(net.fetch(url, { method: "POST", body: ASK }))).toBeInstanceOf(NotChecked);
});

test("a plain GET carries no token, and its body has the same limit", async () => {
  const headers: IncomingMessage["headers"][] = [];
  const { url } = await serve((req, res) => {
    headers.push(req.headers);
    if (req.url === "/big") return forever(res.writeHead(200), Buffer.alloc(1 << 16));
    res.writeHead(404).end("no");
  });
  const net = guard(url, { bodyBytes: 100_000 });
  expect(await net.get(url)).toMatchObject({ status: 404, text: "no" });
  expect(headers[0]!.authorization).toBeUndefined();
  expect(await error(net.get(new URL("/big", url)))).toBeInstanceOf(Failed);
});
