// The stdio bridge as an MCP client runs it: a child process with pipes,
// against a real board or a server that misbehaves. The tests with a real
// board need the release wasm build.

import { BoardHost } from "@caravanserai/core/host";
import { MAX_BODY_BYTES, mcpHandler } from "@caravanserai/core/mcp";
import { wasmUrl } from "@caravanserai/core/wasm";
import { hashToken, liveTokens, standalonePolicy } from "@caravanserai/standalone";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, spyOn, setDefaultTimeout, test } from "bun:test";
import { chmodSync, closeSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type ChildProcess, spawn } from "node:child_process";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { PassThrough, type Readable, Writable } from "node:stream";
import ts from "typescript";
import { bridge, MAX_CANCEL_BYTES, MAX_ECHO_BYTES, MAX_ID_BYTES, MAX_MESSAGE_BYTES, MAX_OPEN, MAX_QUEUED, MAX_QUEUED_BYTES, MAX_UNREAD_BYTES, Unread } from "../src/stdio/bridge";
import { eventsOf } from "../src/stdio/http";
import { boardUrl } from "../src/stdio/target";
import { NODE, NODE_PROXIES, withoutNodeWarning } from "./node";
import { built, cleanUp, scratch } from "./run";

// Each test starts a process or two, which takes seconds on a busy machine.
setDefaultTimeout(120_000);

const ROOT = join(import.meta.dir, "../../..");
const SOURCE = join(import.meta.dir, "..", "src", "stdio");
const MAIN = join(SOURCE, "main.ts");
const TOKEN = "made-up-token-of-alice";
const BOB = "made-up-token-of-bob";

type Json = Record<string, any>;

/** What the running test has to stop. */
const opened: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close();
  await cleanUp();
});

const RUNTIMES: [string, string][] = [["bun", process.execPath], ...(NODE ? [["node", NODE] as [string, string]] : [])];

interface Options {
  args?: string[];
  env?: Record<string, string>;
  runtime?: string;
}

/** The command with a stderr that nobody reads. */
function unheard(runtime: string, url: string): ChildProcess & { stdin: Writable; stdout: Readable } {
  const env = { ...process.env, BOARD_TOKEN: TOKEN };
  if (process.platform === "win32") {
    const child = spawn(runtime, [MAIN, url], { env, stdio: ["pipe", "pipe", "pipe"] });
    opened.push(() => child.kill("SIGKILL"));
    child.stderr.pause();
    return child;
  }
  // A pipe of the system's own size: on macOS one of Bun's holds 512 KiB, more
  // than these tests write. Open for both, it waits for no reader and never
  // closes.
  const path = join(scratch(), "stderr");
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  const pipe = openSync(path, "r+");
  const child = spawn(runtime, [MAIN, url], { env, stdio: ["pipe", "pipe", pipe] }) as ReturnType<typeof unheard>;
  closeSync(pipe);
  opened.push(() => child.kill("SIGKILL"));
  return child;
}

/** A bridge to `url` with its pipes in the test's hands. */
function start(url: string, { args = [], env = { BOARD_TOKEN: TOKEN }, runtime = process.execPath }: Options = {}) {
  const child = Bun.spawn([runtime, MAIN, url, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, BOARD_TOKEN: undefined, ...env } });
  opened.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  const err = new Response(child.stderr).text().then(withoutNodeWarning);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  /** The next line it writes to stdout, or undefined at the end. */
  const line = async (): Promise<string | undefined> => {
    for (;;) {
      const end = text.indexOf("\n");
      if (end >= 0) {
        const found = text.slice(0, end);
        text = text.slice(end + 1);
        return found;
      }
      const { done, value } = await reader.read();
      if (done) return text === "" ? undefined : text;
      text += decoder.decode(value, { stream: true });
    }
  };
  return {
    child,
    line,
    /** Write bytes or text to its stdin, just as they are. */
    async write(data: string | Uint8Array) {
      child.stdin.write(data);
      await child.stdin.flush();
    },
    async send(...messages: unknown[]) {
      await this.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(""));
    },
    /** The next message it writes. */
    async next(): Promise<Json> {
      const found = await line();
      if (found === undefined) throw new Error(`the bridge ended: ${await err}`);
      return JSON.parse(found) as Json;
    },
    /** Stop reading its stdout, as a client does that has gone away. */
    closeOutput: () => reader.cancel(),
    /** Close its stdin, and wait for its end. `rest` is every message it still wrote. */
    async end() {
      await child.stdin.end();
      const rest: Json[] = [];
      for (let l = await line(); l !== undefined; l = await line()) rest.push(JSON.parse(l) as Json);
      return { code: await child.exited, rest, err: await err };
    },
    /** Wait for its end without closing its stdin. */
    ended: async () => ({ code: await child.exited, err: await err }),
  };
}

/** Run the bridge to its end with nothing on stdin. */
async function run(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, BOARD_TOKEN: undefined, ...env } });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

interface Seen {
  headers: Headers;
  text: string;
  message: Json;
}

/** A server that answers as `answer` says, and keeps what it was sent. */
function fake(answer: (seen: Seen, req: Request) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 2 * MAX_BODY_BYTES,
    async fetch(req) {
      const text = await req.text();
      const one = { headers: req.headers, text, message: JSON.parse(text) as Json };
      seen.push(one);
      return answer(one, req);
    },
  });
  opened.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/mcp`, seen };
}

const ok = ({ message }: Seen, result: unknown = {}) => Response.json({ jsonrpc: "2.0", id: message.id, result });
const request = (id: string | number, method = "ping", params?: unknown) => ({ jsonrpc: "2.0", id, method, params });
const range = (count: number) => Array.from({ length: count }, (_, i) => i);
const initialize = (id: string | number) => request(id, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });

/** Write a token file as its owner would. */
function tokenFile(token: string, path = join(scratch(), "alice.token")): string {
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  return path;
}

/** A real board that alice and bob have tokens for, served over HTTP. */
async function realBoard() {
  const edge = (subject: string, resource: string) => ({ subject, action: "send:assign", resource });
  const policy = () => standalonePolicy({ edges: [edge("alice", "bob"), edge("bob", "alice")] });
  const host = await BoardHost.start({ dir: join(scratch(), "boards"), wasm: readFileSync(wasmUrl), policy, warn: () => {} });
  opened.push(() => host.close());
  const { board } = await host.create();
  const list = async (alice: string) => [
    { agent: "alice", sha256: await hashToken(alice) },
    { agent: "bob", sha256: await hashToken(BOB) },
  ];
  const tokens = liveTokens(await list(TOKEN));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 2 * MAX_BODY_BYTES, fetch: mcpHandler({ host, board, authenticate: (token) => tokens.check(token) }) });
  opened.push(() => server.stop(true));
  return {
    board,
    url: `http://127.0.0.1:${server.port}/boards/${board}/mcp`,
    /** Replace alice's token on the board. */
    rotate: async (token: string) => tokens.replace(await list(token)),
    assign: (id: string, recipient: string, task: string) => ({ envelope: { v: 1, board, message_id: id, recipient, kind: "assign", payload: { task } } }),
  };
}

describe.skipIf(!built)("the bridge to a real board", () => {
  /** An official client that starts the bridge itself. */
  async function connect(url: string, token: string, runtime = process.execPath) {
    const transport = new StdioClientTransport({ command: runtime, args: [MAIN, url], env: { BOARD_TOKEN: token }, stderr: "pipe" });
    let err = "";
    transport.stderr!.on("data", (chunk) => (err += chunk));
    const client = new Client({ name: "test", version: "1" });
    const errors: Error[] = [];
    client.onerror = (e) => errors.push(e);
    opened.push(() => client.close());
    await client.connect(transport);
    return { client, errors, err: () => err };
  }

  for (const [name, runtime] of RUNTIMES) {
    test(`lists the tools and makes a write for an official client, run by ${name}`, async () => {
      const { url, board, assign } = await realBoard();
      const { client, errors, err } = await connect(url, TOKEN, runtime);
      expect(client.getInstructions()).toContain("alice");
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("send");
      const sent = await client.callTool({ name: "send", arguments: assign("m1", "bob", "Count the pages.") });
      expect(sent.structuredContent).toMatchObject({ board, seq: 1, sender: "alice" });
      await client.close();
      expect(errors).toEqual([]);
      expect(withoutNodeWarning(err())).toBe("");
    });
  }

  test("runs twice on one board, for two agents", async () => {
    const { url, board, assign } = await realBoard();
    const [alice, bob] = await Promise.all([connect(url, TOKEN), connect(url, BOB)]);
    const [a, b] = await Promise.all([
      alice.client.callTool({ name: "send", arguments: assign("a1", "bob", "Zähle die Seiten. 数える") }),
      bob.client.callTool({ name: "send", arguments: assign("b1", "alice", "Count the images.") }),
    ]);
    expect([a, b].map((r) => (r.structuredContent as Json).seq).sort()).toEqual([1, 2]);
    const inbox = await bob.client.callTool({ name: "inbox", arguments: { board } });
    expect(inbox.structuredContent).toMatchObject({ items: [{ envelope: { sender: "alice", payload: { task: "Zähle die Seiten. 数える" } } }] });
  });

  test("answers a call that waits with the delivery, and the calls after it meanwhile", async () => {
    const { url, board, assign } = await realBoard();
    const [bob, { client }] = [start(url, { env: { BOARD_TOKEN: BOB } }), await connect(url, TOKEN)];
    await bob.send(initialize(0));
    expect(await bob.next()).toMatchObject({ id: 0 });
    await bob.send(request(1, "tools/call", { name: "inbox", arguments: { board, wait_ms: 50_000 } }));
    // Half a second is enough for an answer that does not wait.
    await Bun.sleep(500);
    await bob.send(request(2));
    expect(await bob.next()).toMatchObject({ id: 2 });
    await client.callTool({ name: "send", arguments: assign("m1", "bob", "Count the pages.") });
    expect(await bob.next()).toMatchObject({ id: 1, result: { structuredContent: { items: [{ envelope: { message_id: "m1" } }] } } });
  });

  test("says what to do when the board stops taking its token, and goes on when the token file has a new one", async () => {
    const { url, rotate } = await realBoard();
    const file = tokenFile(TOKEN);
    const b = start(url, { args: ["--token-file", file], env: {} });
    await b.send(initialize(0), request(1));
    expect(await b.next()).toMatchObject({ id: 0, result: { serverInfo: { name: "caravanserai" } } });
    expect(await b.next()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    const fresh = "made-up-second-token";
    await rotate(fresh);
    await b.send(request(2));
    const refused = await b.next();
    expect(refused).toMatchObject({ id: 2, error: { code: -32603, data: { error: "unauthenticated", status: 401 } } });
    expect(refused.error.message).toContain("token file");

    tokenFile(fresh, file);
    await b.send(request(3));
    expect(await b.next()).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
    const { code, err } = await b.end();
    expect(code).toBe(0);
    expect(err.trimEnd().split("\n")).toHaveLength(1);
    expect(err + JSON.stringify(refused)).not.toMatch(/made-up/);
  });

  test("passes a write just under the limit on whole, and refuses a larger message itself", async () => {
    const { url, board, assign } = await realBoard();
    const b = start(url);
    await b.send(initialize(0));
    await b.next();
    // The board has a limit of its own for an envelope, and refuses this one as it should.
    const call = (id: number, bytes: number) => {
      const make = (n: number) => JSON.stringify(request(id, "tools/call", { name: "send", arguments: assign("m1", "bob", "é".repeat(n)) }));
      const room = bytes - Buffer.byteLength(make(0));
      return make(room >> 1) + " ".repeat(room % 2);
    };
    const largest = call(1, MAX_BODY_BYTES);
    expect(Buffer.byteLength(largest)).toBe(MAX_BODY_BYTES);
    await b.write(`${largest}\n`);
    expect(await b.next()).toMatchObject({ id: 1, result: { isError: true } });
    await b.write(`${call(2, MAX_BODY_BYTES + 1)}\n`);
    expect(await b.next()).toMatchObject({ id: 2, error: { code: -32600, data: { error: "too_large", limit: MAX_BODY_BYTES } } });
    await b.send(request(3, "tools/call", { name: "inbox", arguments: { board } }));
    expect(await b.next()).toMatchObject({ id: 3, result: { structuredContent: { items: [] } } });
    expect((await b.end()).code).toBe(0);
  });
});

test("the limit on a message is the endpoint's", () => {
  expect(MAX_MESSAGE_BYTES).toBe(MAX_BODY_BYTES);
});

describe("messages", () => {
  test("are taken from lines however they arrive, and answered one to a line", async () => {
    const { url, seen } = fake((s) => ok(s, { text: "one\nß" }));
    const b = start(url);
    // Two in one chunk, with CRLF and an empty line, then one in three parts, cut inside a character.
    await b.write(`${JSON.stringify(request(1))}\r\n\r\n${JSON.stringify(request("two"))}\n`);
    expect([(await b.next()).id, (await b.next()).id].sort()).toEqual([1, "two"]);
    const bytes = Buffer.from(`${JSON.stringify(request(3, "ping", { text: "ß数" }))}\n`);
    const cut = bytes.indexOf(Buffer.from("数")) + 1;
    for (const part of [bytes.subarray(0, 5), bytes.subarray(5, cut), bytes.subarray(cut)]) {
      await b.write(part);
      await Bun.sleep(30);
    }
    expect(await b.next()).toEqual({ jsonrpc: "2.0", id: 3, result: { text: "one\nß" } });
    expect(seen.at(-1)!.message.params).toEqual({ text: "ß数" });
    // The last line may end with the input.
    await b.write(JSON.stringify(request(4)));
    expect(await b.end()).toMatchObject({ code: 0, rest: [{ id: 4 }], err: "" });
  });

  test("reach the board as they are, with the headers of the transport", async () => {
    const { url, seen } = fake((s) => ok(s));
    const b = start(url);
    const text = '{"id":1, "jsonrpc":"2.0","method":"ping","params":{"n":1.0,"big":12345678901234567890}}';
    await b.write(`${text}\n`);
    await b.next();
    expect(seen[0]!.text).toBe(text);
    const { headers } = seen[0]!;
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("accept")).toBe("application/json, text/event-stream");
    expect(headers.get("mcp-protocol-version")).toBeNull();
  });

  test("with a number as id that another one can be mistaken for are refused, and cancel nothing", async () => {
    let answer = () => {};
    const cancelled = new Promise<void>((r) => (answer = r));
    const { url, seen } = fake(async (s) => {
      if (s.message.id === undefined) return new Response(null, { status: 202 });
      await cancelled;
      return ok(s);
    });
    const b = start(url);
    const last = Number.MAX_SAFE_INTEGER;
    await b.send(request(last), request(-last));
    // As text, as JavaScript has no number for some of them.
    for (const id of ["9007199254740992", "9007199254740993", "-9007199254740992", "1.5", "1e300", "1e-7", "1.00000000000000001", "9007199254740991.1"]) {
      await b.write(`{"jsonrpc":"2.0","id":${id},"method":"ping"}\n`);
      const refused = (await b.line())!;
      const { id: read, error } = JSON.parse(refused);
      expect(error).toMatchObject({ code: -32600, message: expect.stringContaining(`the id is not a whole number from -${last} to ${last}`) });
      if (Number.isSafeInteger(Number(id))) {
        // A client would read it as the id of another call, which may be a good one.
        expect(read).toBeUndefined();
        expect(error.data).toEqual({ id });
      } else {
        expect(refused).toContain(`"id":${id},`);
        expect(error.data).toBeUndefined();
      }
    }
    // This one is `last` once it is parsed.
    await b.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":9007199254740991.1}}\n');
    while (seen.length < 3) await Bun.sleep(5);
    answer();
    expect([(await b.next()).id, (await b.next()).id].sort((x, y) => x - y)).toEqual([-last, last]);
    expect(seen.filter((s) => s.message.id !== undefined)).toHaveLength(2);
    expect(await b.end()).toMatchObject({ code: 0, rest: [] });
  });

  test("may have a whole number as id however it is written", async () => {
    const { url } = fake((s) => ok(s));
    const b = start(url);
    for (const [text, id] of [["5.0", 5], ["6e0", 6], ["70.00e-1", 7], ["0.8E+1", 8], ["-0.0", 0], ["9007199254740991.0", Number.MAX_SAFE_INTEGER]] as const) {
      await b.write(`{"jsonrpc":"2.0","id":${text},"method":"ping"}\n`);
      expect(await b.next()).toEqual({ jsonrpc: "2.0", id, result: {} });
    }
    expect(await b.end()).toMatchObject({ code: 0, rest: [] });
  });

  test("reach the board however deep they are nested", async () => {
    const { url, seen } = fake((s) => ok(s));
    const b = start(url);
    const text = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"n":1.5,"deep":${"[".repeat(20_000)}${"]".repeat(20_000)}}}`;
    await b.write(`${text}\n`);
    expect(await b.next()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(seen[0]!.text === text).toBe(true);
    expect(await b.end()).toMatchObject({ code: 0, rest: [] });
  });

  test("with an id that can be mistaken for another one are refused however deep they are nested", async () => {
    let answer = () => {};
    const released = new Promise<void>((r) => (answer = r));
    const { url, seen } = fake(async (s) => {
      if (s.message.id === undefined) return new Response(null, { status: 202 });
      if (s.message.id === 1) await released;
      return ok(s);
    });
    const b = start(url);
    const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
    await b.send(request(1));
    while (seen.length < 1) await Bun.sleep(5);
    // The second one has the name of the member written with an escape.
    for (const name of ["id", "i\\u0064"]) {
      await b.write(`{"jsonrpc":"2.0","${name}":1.00000000000000001,"method":"ping","params":{"deep":${deep}}}\n`);
      const refused = await b.next();
      expect(refused.error).toMatchObject({ code: -32600, data: { id: "1.00000000000000001" } });
      expect(refused.id).toBeUndefined();
    }
    // What is called id elsewhere is not the client's id for a call.
    for (const id of ["named", 3]) {
      const text = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"ping","params":{"id":1.5,"requestId":[1.5],"deep":${deep}}}`;
      await b.write(`${text}\n`);
      expect(await b.next()).toEqual({ jsonrpc: "2.0", id, result: {} });
      expect(seen.at(-1)!.text === text).toBe(true);
    }
    // Of two members with one name, the last one counts, as for `JSON.parse`.
    await b.write('{"jsonrpc":"2.0","id":1.00000000000000001,"id":4,"method":"ping"}\n{"jsonrpc":"2.0","id":5,"id":1.00000000000000001,"method":"ping"}\n');
    const both = [await b.next(), await b.next()];
    expect(both.find((m) => m.id !== undefined)).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
    expect(both.find((m) => m.id === undefined)!.error.data).toEqual({ id: "1.00000000000000001" });
    await b.write(`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1.00000000000000001,"_meta":{"deep":${deep}}}}\n`);
    await b.send(request(2));
    while (!seen.some((s) => s.message.id === 2)) await Bun.sleep(5);
    answer();
    const { code, rest } = await b.end();
    expect(code).toBe(0);
    expect(rest.filter((m) => m.id !== undefined).map((m) => m.id).sort()).toEqual([1, 2]);
    expect(seen.filter((s) => s.message.id === 1)).toHaveLength(1);
  });

  test("in a batch are refused one by one, also when the id is none", async () => {
    const { url, seen } = fake((s) => ok(s));
    const b = start(url);
    const ids = ["1", "9007199254740993", "null", '"two"', "1.00000000000000001"];
    await b.write(`[{"jsonrpc":"2.0","method":"note"},${ids.map((id) => `{"jsonrpc":"2.0","id":${id},"method":"ping"}`).join()}]\n`);
    const refused = [await b.line(), await b.line(), await b.line(), await b.line(), await b.line()];
    expect(refused.map((line) => /^{"jsonrpc":"2.0","id":([^,]*),/.exec(line!)?.[1])).toEqual(["1", "9007199254740993", undefined, '"two"', undefined]);
    expect(JSON.parse(refused[4]!).error.data).toEqual({ id: "1.00000000000000001" });
    for (const line of refused) expect(JSON.parse(line!).error).toMatchObject({ code: -32600, message: expect.stringContaining("batches are not taken") });
    expect(await b.end()).toMatchObject({ code: 0, rest: [] });
    expect(seen).toEqual([]);
  });

  test("after initialize carry the version and the session the server gave, also when they were sent early", async () => {
    const { url, seen } = fake(async (s) => {
      if (s.message.method !== "initialize") return s.message.id === undefined ? new Response(null, { status: 202 }) : ok(s);
      await Bun.sleep(200);
      return Response.json({ jsonrpc: "2.0", id: s.message.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }, { headers: { "Mcp-Session-Id": "session-1" } });
    });
    const b = start(url);
    await b.send(initialize(0), { jsonrpc: "2.0", method: "notifications/initialized" }, request(1));
    expect((await b.next()).id).toBe(0);
    expect((await b.next()).id).toBe(1);
    await b.send(initialize(2));
    expect((await b.next()).id).toBe(2);
    const sent = seen.map((s) => [s.message.method, s.headers.get("mcp-protocol-version"), s.headers.get("mcp-session-id")]);
    expect(sent[0]).toEqual(["initialize", null, null]);
    expect(sent.slice(1, 3).sort()).toEqual([
      ["notifications/initialized", "2025-06-18", "session-1"],
      ["ping", "2025-06-18", "session-1"],
    ]);
    // A new handshake starts from nothing.
    expect(sent[3]).toEqual(["initialize", null, null]);
  });

  test("run at the same time, and each answer goes out when it comes", async () => {
    let second = () => {};
    const answered = new Promise<void>((r) => (second = r));
    const { url } = fake(async (s) => {
      if (s.message.id === 1) await answered;
      return ok(s);
    });
    const b = start(url);
    await b.send(request(1), request(2));
    expect((await b.next()).id).toBe(2);
    second();
    expect((await b.next()).id).toBe(1);
  });

  for (const [name, runtime] of RUNTIMES) {
    test(`get one whole line each, and wait for a client that is slow to read, run by ${name}`, async () => {
      const { url, seen } = fake((s) => ok(s, { text: String(s.message.id).repeat(300_000) }));
      const b = start(url, { runtime });
      const ids = Array.from({ length: 100 }, (_, i) => 100 + i);
      const sending = b.send(...ids.map((id) => request(id)));
      while (seen.length < MAX_OPEN) await Bun.sleep(5);
      await Bun.sleep(500);
      // Nobody has read an answer, so no more calls went out than may be under
      // way, but for the one or two answers that the pipe and this process hold.
      expect(seen.length).toBeLessThanOrEqual(MAX_OPEN + 4);
      const got: number[] = [];
      for (const _ of ids) {
        const { id, result } = await b.next();
        expect(result.text.length).toBe(900_000);
        got.push(id);
      }
      await sending;
      expect(got.sort()).toEqual(ids);
      expect(await b.end()).toEqual({ code: 0, rest: [], err: "" });
    });
  }

  test("that are no requests get no answer", async () => {
    const { url, seen } = fake((s) => (s.message.method === "ping" ? ok(s) : s.message.id === 7 ? new Response("no", { status: 500 }) : new Response(null, { status: 202 })));
    const b = start(url);
    await b.send({ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 7, result: {} }, request(1));
    expect(await b.next()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const { code, rest, err } = await b.end();
    expect([code, rest]).toEqual([0, []]);
    expect(seen).toHaveLength(3);
    // The one that failed is a line on stderr.
    expect(err).toMatch(/^caravanserai-stdio: .*HTTP 500.*\n$/);
  });

  test("that are not MCP are refused by the bridge, by id where they have one", async () => {
    const { url, seen } = fake((s) => ok(s));
    const b = start(url);
    const refused = async (line: string | Uint8Array, code: number, ...ids: unknown[]) => {
      await b.write(line);
      await b.write("\n");
      for (const id of ids) {
        const answer = await b.next();
        expect([line, answer.id, answer.error.code]).toEqual([line, id, code]);
      }
    };
    await refused('{"jsonrpc":"2.0","id":1,', -32700, undefined);
    await refused(new Uint8Array([0x22, 0xff, 0x22]), -32700, undefined);
    await refused("3", -32600, undefined);
    await refused('{"jsonrpc":"2.0","id":null,"method":"ping"}', -32600, undefined);
    await refused('{"jsonrpc":"2.0","id":4}', -32600, 4);
    await refused(JSON.stringify([request(5), { jsonrpc: "2.0", method: "x" }, request("six")]), -32600, 5, "six");
    await refused("[]", -32600, undefined);
    const long = `${"é".repeat(MAX_ID_BYTES / 2)}x`;
    const longest = "é".repeat(MAX_ECHO_BYTES / 2);
    // An id that is too long for a call still comes back, so that the client knows which call failed.
    await refused(JSON.stringify(request(long)), -32600, long);
    await refused(JSON.stringify(request(longest, "ping", "x".repeat(MAX_MESSAGE_BYTES))), -32600, longest);
    // But not one of any size, whatever else is wrong with its message.
    await refused(JSON.stringify(request(`${longest}x`)), -32600, undefined);
    await refused(JSON.stringify(request("x".repeat(5 * MAX_MESSAGE_BYTES))), -32600, undefined);
    await refused(JSON.stringify({ id: `${longest}x` }), -32600, undefined);
    await refused(JSON.stringify([request(`${longest}x`), request(8)]), -32600, undefined, 8);
    // Too long to look for an id in.
    await refused("x".repeat(9 * MAX_MESSAGE_BYTES), -32600, undefined);
    await b.send(request(7));
    expect((await b.next()).id).toBe(7);
    expect(seen).toHaveLength(1);
    expect((await b.end()).code).toBe(0);
  });

  test("that the client cancels are dropped without an answer, and the board is told", async () => {
    let dropped = () => {};
    const gone = new Promise<void>((r) => (dropped = r));
    const { url, seen } = fake((s, req) => {
      if (s.message.id === 1) {
        req.signal.addEventListener("abort", dropped);
        return new Promise<Response>(() => {});
      }
      return s.message.id === undefined ? new Response(null, { status: 202 }) : ok(s);
    });
    const b = start(url);
    await b.send(request(1));
    while (seen.length === 0) await Bun.sleep(10);
    await b.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    await gone;
    await b.send(request(2));
    expect((await b.next()).id).toBe(2);
    expect(await b.end()).toEqual({ code: 0, rest: [], err: "" });
    expect(seen.map((s) => s.message.method)).toContain("notifications/cancelled");
  });
});

describe("while as many calls are under way as may be", () => {
  const cancelled = (requestId: string | number) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  const hung = Array.from({ length: MAX_OPEN }, (_, i) => request(i, "hang"));
  const ids = (messages: Json[]) => messages.map((m) => m.id);
  /** The numbers from `from` up to, but not with, `to`. */
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
  const until = async (done: () => boolean) => {
    for (const from = Date.now(); !done(); await Bun.sleep(10)) if (Date.now() - from > 30_000) throw new Error("it has not come to that in 30 seconds");
  };

  /** A server that answers a "hang" only when told to. */
  function hanging() {
    const release = new Map<unknown, () => void>();
    const server = fake(async (s) => {
      if (s.message.id === undefined) return new Response(null, { status: 202 });
      if (s.message.method === "hang") await new Promise<void>((r) => release.set(s.message.id, r));
      return ok(s);
    });
    return { ...server, release: (id: unknown) => release.get(id)!() };
  }

  /** The bridge in this process, with its limits in the test's hands. */
  function here(url: string, drainMs = 200) {
    const input = new PassThrough();
    const output = new PassThrough();
    const log: string[] = [];
    const got: Json[] = [];
    let text = "";
    output.on("data", (chunk) => {
      const lines = (text += chunk).split("\n");
      text = lines.pop()!;
      got.push(...lines.map((l) => JSON.parse(l) as Json));
    });
    const token = { remedy: "", read: () => TOKEN, again: () => undefined };
    const over = bridge({ url: new URL(url), bearer: TOKEN, token, input, output, log: (line) => log.push(line), drainMs });
    return {
      got,
      log,
      send: (...messages: unknown[]) => void input.write(messages.map((m) => `${JSON.stringify(m)}\n`).join("")),
      async end() {
        input.end();
        await over;
      },
    };
  }

  for (const [name, runtime] of RUNTIMES) {
    test(`a cancel is still acted on, for a call that waits too, run by ${name}`, async () => {
      const { url, seen } = hanging();
      const b = start(url, { runtime });
      await b.send(...hung, request("waits"), request("next"));
      await until(() => seen.length === MAX_OPEN);
      await b.send(cancelled("waits"), cancelled(0));
      expect((await b.next()).id).toBe("next");
      await b.send(...hung.slice(1).map((m) => cancelled(m.id)));
      expect(await b.end()).toEqual({ code: 0, rest: [], err: "" });
      // The board never had the call that waited, so it does not hear of it.
      expect(ids(seen.map((s) => s.message))).not.toContain("waits");
      const told = seen.filter((s) => s.message.method === "notifications/cancelled").map((s) => s.message.params.requestId);
      expect(told.sort((x, y) => x - y)).toEqual(ids(hung));
    });

    test(`the end of the input is still seen, run by ${name}`, async () => {
      // These calls are never silent for long, so only the end of the bridge stops them.
      const { url, seen } = fake(
        () =>
          new Response(
            new ReadableStream({
              async pull(c) {
                await Bun.sleep(500);
                c.enqueue(new TextEncoder().encode(": comment\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      const b = start(url, { runtime });
      await b.send(...hung, request("waits"), { jsonrpc: "2.0", method: "notifications/x" }, request("too"));
      await until(() => seen.length === MAX_OPEN);
      const end = await Promise.race([b.end(), Bun.sleep(40_000)]);
      if (!end) throw new Error("the bridge is still there after 40 seconds");
      expect(end.code).toBe(0);
      const error = new Map(end.rest.map((m) => [m.id, m.error]));
      expect(end.rest).toHaveLength(MAX_OPEN + 2);
      for (const id of ids(hung)) expect(error.get(id)).toMatchObject({ code: -32603, data: { error: "no_answer" } });
      for (const id of ["waits", "too"]) expect(error.get(id)).toMatchObject({ code: -32603, message: expect.stringContaining("not sent"), data: { error: "not_sent" } });
      expect(seen).toHaveLength(MAX_OPEN);
    });
  }

  test("the board hears of a call that is canceled, also when no more messages can wait", async () => {
    const { url, seen } = hanging();
    const b = here(url);
    b.send(...hung);
    await until(() => seen.length === MAX_OPEN);
    b.send(...range(1000, 1000 + MAX_QUEUED).map((id) => request(id)), cancelled(0), cancelled(1));
    await until(() => b.got.length === MAX_QUEUED);
    const told = seen.flatMap((s, at) => (s.message.method === "notifications/cancelled" ? [[s.message.params.requestId, at < MAX_OPEN + 4]] : []));
    expect(told.sort()).toEqual([
      [0, true],
      [1, true],
    ]);
    expect(b.log).toEqual([]);
    await b.end();
  });

  test("but only its id when the notification is large", async () => {
    const { url, seen } = hanging();
    const b = here(url);
    const reason = "x".repeat(MAX_CANCEL_BYTES);
    const large = (id: number, times = 1) => ({ ...cancelled(id), params: { requestId: id, reason: reason.repeat(times) } });
    const small = { ...cancelled(3), params: { requestId: 3, reason: "too slow" } };
    b.send(...hung);
    await until(() => seen.length === MAX_OPEN);
    b.send(...range(1000, 1000 + MAX_QUEUED).map((id) => request(id)), large(0), large(1, 80), small);
    await until(() => b.got.length === MAX_QUEUED);
    const told = seen.slice(0, MAX_OPEN + 6).flatMap(({ message }) => (message.id === undefined ? [message] : []));
    expect(told.sort((x, y) => x.params.requestId - y.params.requestId)).toEqual([cancelled(0), cancelled(1), small]);
    expect(b.log).toEqual([]);
    await b.end();
  });

  test("only a notification cancels a call", async () => {
    const { url, seen } = hanging();
    const b = here(url);
    b.send(...hung);
    await until(() => seen.length === MAX_OPEN);
    b.send(request("waits"), { ...cancelled("waits"), id: "asks" }, { ...cancelled("waits"), jsonrpc: "1.0" }, { ...cancelled(1), id: "asks too" }, cancelled(0));
    await until(() => b.got.length === 3);
    expect(ids(b.got).sort()).toEqual(["asks", "asks too", "waits"]);
    expect(seen.filter((s) => s.message.method === "notifications/cancelled")).toHaveLength(4);
    await b.end();
    expect(ids(b.got)).toContain(1);
    expect(ids(b.got)).not.toContain(0);
  });

  test("the others go out in the order they came in", async () => {
    const { url, seen, release } = hanging();
    const b = here(url);
    b.send(...hung);
    await until(() => seen.length === MAX_OPEN);
    const later = range(100, 110);
    b.send(...later.map((id) => request(id, "hang")));
    for (const i of later.keys()) {
      release(i);
      await until(() => seen.length === MAX_OPEN + i + 1);
    }
    expect(ids(seen.slice(MAX_OPEN).map((s) => s.message))).toEqual(later);
    expect(ids(b.got)).toEqual(range(0, later.length));
    await b.end();
  });

  test("only so many wait, and each one more is refused at once", async () => {
    const { url, seen } = hanging();
    // While a handshake is under way, everything after it waits.
    for (const first of [hung, [initialize("init")]]) {
      seen.length = 0;
      const server = first === hung ? url : fake((s) => new Promise<Response>(() => seen.push(s))).url;
      const b = here(server);
      b.send(...first);
      await until(() => seen.length === first.length);
      const waiting = range(1000, 1000 + MAX_QUEUED);
      b.send(...waiting.map((id) => request(id)), request("over"), { jsonrpc: "2.0", method: "notifications/x" }, request("more"));
      await until(() => b.got.length === 2);
      expect(ids(b.got)).toEqual(["over", "more"]);
      expect(b.got[0]).toMatchObject({ error: { code: -32603, message: expect.stringContaining("not sent"), data: { error: "not_sent" } } });
      expect(b.log).toHaveLength(1);
      // One that is cancelled makes room for another.
      b.send(cancelled(1000), request("fits"), request("last"));
      await until(() => b.got.length === 3);
      expect(b.got[2]!.id).toBe("last");
      await b.end();
      expect(seen).toHaveLength(first.length);
      expect(new Set(ids(b.got))).toEqual(new Set([...ids(first), ...waiting.slice(1), "over", "more", "fits", "last"]));
      expect(b.got).toHaveLength(first.length + MAX_QUEUED + 3);
    }
  });

  test("only so many bytes wait", async () => {
    const { url, seen } = hanging();
    const b = here(url);
    b.send(...hung);
    await until(() => seen.length === MAX_OPEN);
    const large = (id: string) => {
      const room = MAX_MESSAGE_BYTES - JSON.stringify(request(id, "ping", "")).length;
      return request(id, "ping", "x".repeat(room));
    };
    const waiting = range(0, MAX_QUEUED_BYTES / MAX_MESSAGE_BYTES).map((i) => `large-${i}`);
    b.send(...waiting.map(large), request("over"));
    await until(() => b.got.length === 1);
    expect(b.got[0]).toMatchObject({ id: "over", error: { data: { error: "not_sent" } } });
    await b.end();
    expect(ids(b.got).sort()).toEqual([...ids(hung), ...waiting, "over"].sort());
  });
});

describe("a client that does not read", () => {
  const token = { remedy: "", read: () => TOKEN, again: () => undefined };
  const nowhere = new URL("http://127.0.0.1:1/mcp");
  /** An output that nobody reads until `read` is called, which returns the lines so far from then on. */
  function unread() {
    const output = new PassThrough();
    let text = "";
    return {
      output,
      read: () => {
        output.on("data", (chunk) => (text += chunk));
        return () => text.split("\n").slice(0, -1);
      },
    };
  }

  /** An output that takes one write in 20 only after `ms`. */
  function slow(ms: number) {
    let count = 0;
    let writes = 0;
    const output = new Writable({
      write(chunk: Buffer, _, done) {
        for (const byte of chunk) if (byte === 0x0a) count++;
        if (ms > 0 && ++writes % 20 === 0) setTimeout(done, ms);
        else done();
      },
    });
    return { output, count: () => count };
  }

  // Both make over 1.5 times the errors that may wait.
  const LINES = 50_000;
  const BATCH = 400_000;
  const inputs: [string, number, () => AsyncGenerator<Buffer>][] = [
    ...["x", "語"].map((letter): [string, number, () => AsyncGenerator<Buffer>] => {
      const line = `${JSON.stringify({ id: letter.repeat(Math.floor(MAX_ID_BYTES / Buffer.byteLength(letter))) })}\n`;
      return [
        `many lines with ids of ${letter}`,
        LINES,
        async function* () {
          for (const _ of range(LINES / 50)) yield Buffer.from(line.repeat(50));
        },
      ];
    }),
    [
      "one batch",
      BATCH,
      async function* () {
        yield Buffer.from(`[${range(BATCH).map((id) => `{"method":"","id":${id}}`).join()}]\n`);
      },
    ],
  ];

  test.each(inputs)("ends the bridge when it leaves too many errors, of %s", async (_, count, input) => {
    // Each refusal is made by one call.
    const made = spyOn(JSON, "stringify");
    const from = Date.now();
    const over = await bridge({ url: nowhere, bearer: TOKEN, token, input: input(), output: unread().output, log: () => {}, stallMs: 300 }).catch((e) => e);
    const calls = made.mock.calls.length;
    const bytes = calls * Buffer.byteLength(JSON.stringify(made.mock.calls[0]![0]));
    made.mockRestore();
    expect(over).toBeInstanceOf(Unread);
    expect(Date.now() - from).toBeGreaterThan(290);
    expect(calls).toBeLessThan(count);
    expect(bytes).toBeGreaterThan(MAX_UNREAD_BYTES / 2);
    expect(bytes).toBeLessThan(MAX_UNREAD_BYTES * 1.1);
  });

  // The slow one needs far longer than `stallMs` for all of them.
  test.each(inputs)("but not when it reads them, at once or slowly, of %s", async (_, count, input) => {
    for (const ms of [0, 40]) {
      const { output, count: lines } = slow(ms);
      const from = Date.now();
      await bridge({ url: nowhere, bearer: TOKEN, token, input: input(), output, log: () => {}, stallMs: 300, drainMs: 100 });
      expect(lines()).toBe(count);
      if (ms > 0) expect(Date.now() - from).toBeGreaterThan(1_000);
    }
  });

  // Bun's stdout does that when the client has room for all of it.
  test.each(inputs)("nor when a write is done before it returns, of %s", async (_, count, input) => {
    let lines = 0;
    const output = new (class extends PassThrough {
      override write(...[chunk, done]: any[]): boolean {
        // The others have to wait behind the first one.
        if (lines === 0) setTimeout(done, 100);
        else done();
        for (const byte of chunk) if (byte === 0x0a) lines++;
        return true;
      }
    })();
    await bridge({ url: nowhere, bearer: TOKEN, token, input: input(), output, log: () => {}, stallMs: 1_000, drainMs: 100 });
    expect(lines).toBe(count);
  });

  test("gets the answers that wait at the end of its input as long as it reads, also one large answer", async () => {
    const { url } = fake((s) => ok(s, { text: "x".repeat(10_000_000) }));
    // The bridge parses an answer once all of it has come.
    const parsed = spyOn(JSON, "parse");
    opened.push(() => parsed.mockRestore());
    /** Four requests. It ends when the bridge has all their answers, so that these wait for the client alone. */
    async function* input(ends = () => {}) {
      parsed.mockClear();
      yield Buffer.from(range(4).map((id) => `${JSON.stringify(request(id))}\n`).join(""));
      while (parsed.mock.calls.filter(([text]) => text.length > 10_000_000).length < 4) await Bun.sleep(5);
      ends();
    }
    const { output, count } = slow(40);
    // The client takes nothing before the input ends.
    output.cork();
    let from = 0;
    const ends = () => {
      from = Date.now();
      output.uncork();
    };
    // Each answer takes longer than `stallMs`, and all of them longer than `drainMs` and the second that comes after it.
    await bridge({ url: new URL(url), bearer: TOKEN, token, input: input(ends), output, log: () => {}, stallMs: 200, drainMs: 100 });
    expect(count()).toBe(4);
    expect(Date.now() - from).toBeGreaterThan(1_100);
    // And one that does not read ends the bridge.
    const over = bridge({ url: new URL(url), bearer: TOKEN, token, input: input(), output: unread().output, log: () => {}, stallMs: 200, drainMs: 200 });
    expect((await over.catch((e) => e)).message).toBe("the client stopped reading before it had every answer");
  });

  test("leaves nothing behind of the calls it cancels", async () => {
    const progress = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { text: "x".repeat(1024 * 1024) } })}\n\n`;
    const answer = `data: ${JSON.stringify({ jsonrpc: "2.0", id: "last", result: {} })}\n\n`;
    const { url, seen } = fake(({ message }) => {
      if (message.id === undefined) return new Response(null, { status: 202 });
      return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(message.id === "last" ? answer : progress)) }), { headers: { "content-type": "text/event-stream" } });
    });
    async function* input() {
      for (let id = 0; id < 60; id++) {
        yield Buffer.from(`${JSON.stringify(request(id))}\n`);
        while (!seen.some((s) => s.message.id === id)) await Bun.sleep(1);
        // Mostly long enough for the bridge to have the progress, so that there
        // is something to drop. What comes out does not depend on it.
        await Bun.sleep(30);
        yield Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`);
      }
      yield Buffer.from(`${JSON.stringify(request("last"))}\n`);
    }
    const { output, read } = unread();
    const over = bridge({ url: new URL(url), bearer: TOKEN, token, input: input(), output, log: () => {} });
    while (!seen.some((s) => s.message.id === "last")) await Bun.sleep(10);
    const lines = read();
    await over;
    await Bun.sleep(50);
    // The client may have begun to take the first one before it was canceled.
    expect(lines().length).toBeLessThanOrEqual(2);
    expect(JSON.parse(lines().at(-1)!)).toEqual({ jsonrpc: "2.0", id: "last", result: {} });
  });

  test("gets no error of a call that it canceled before it read the error", async () => {
    const { url, seen } = fake((s) => (s.message.id === "fails" ? new Response("", { status: 500 }) : ok(s)));
    let text = "";
    let held: (() => void) | undefined;
    let reads = false;
    const output = new Writable({
      write(chunk, _, done) {
        text += chunk;
        if (reads) done();
        else held = done;
      },
    });
    const input = new PassThrough();
    const send = (message: unknown) => void input.write(`${JSON.stringify(message)}\n`);
    const log: string[] = [];
    const over = bridge({ url: new URL(url), bearer: TOKEN, token, input, output, log: (line) => log.push(line) });
    send(request("first"));
    while (held === undefined) await Bun.sleep(5);
    send(request("fails"));
    // The error is made in the same step as this line.
    while (log.length === 0) await Bun.sleep(5);
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "fails" } });
    while (!seen.some((s) => s.message.method === "notifications/cancelled")) await Bun.sleep(5);
    reads = true;
    held();
    input.end();
    await over;
    expect(text.trimEnd().split("\n").map((line) => JSON.parse(line).id)).toEqual(["first"]);
  });

  test("gets no error of a call that it canceled while it took the message before", async () => {
    const { url, seen } = fake(() => new Response("", { status: 500 }));
    const chunks: Buffer[] = [];
    const held: (() => void)[] = [];
    let reads = false;
    const output = new Writable({
      write(chunk, _, done) {
        chunks.push(chunk);
        if (reads) done();
        else held.push(done);
      },
    });
    const input = new PassThrough();
    const send = (message: unknown) => void input.write(`${JSON.stringify(message)}\n`);
    const log: string[] = [];
    const over = bridge({ url: new URL(url), bearer: TOKEN, token, input, output, log: (line) => log.push(line) });
    send({ id: "first" });
    while (held.length < 1) await Bun.sleep(5);
    // The error about this one takes two writes, though it has far fewer characters than one write has bytes.
    const large = "語".repeat(Math.floor(MAX_ECHO_BYTES / 3));
    send({ id: large });
    send(request("fails"));
    while (log.length === 0) await Bun.sleep(5);
    held[0]!();
    while (held.length < 2) await Bun.sleep(5);
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "fails" } });
    while (!seen.some((s) => s.message.method === "notifications/cancelled")) await Bun.sleep(5);
    reads = true;
    held[1]!();
    input.end();
    await over;
    const text = Buffer.concat(chunks).toString();
    expect(text.trimEnd().split("\n").map((line) => JSON.parse(line).id)).toEqual(["first", large]);
  });

  test("does not hide the end of its input, and gets every answer when it reads after all", async () => {
    // Almost all the errors that may wait, and then far more input than a pipe holds.
    const refused = range(25_000).map((i) => ({ id: `${i}-${"x".repeat(1_000)}` }));
    const calls = range(MAX_OPEN + 10).map((i) => request(i, "hang", "x".repeat(200_000)));
    const { url, seen } = fake(() => new Promise<Response>(() => {}));
    async function* input() {
      for (const message of [...refused, ...calls]) yield Buffer.from(`${JSON.stringify(message)}\n`);
      // The end of the input gives the calls under way little time.
      while (seen.length < MAX_OPEN) await Bun.sleep(5);
    }
    const { output, read } = unread();
    const log: string[] = [];
    const from = Date.now();
    const over = bridge({ url: new URL(url), bearer: TOKEN, token, input: input(), output, log: (line) => log.push(line), drainMs: 1_500 });
    while (!log.some((line) => line.startsWith("the input ended"))) {
      if (Date.now() - from > 30_000) throw new Error("the end of the input was not seen");
      await Bun.sleep(10);
    }
    const lines = read();
    await over;
    await Bun.sleep(50);
    expect(seen).toHaveLength(MAX_OPEN);
    const ids = lines().map((line) => JSON.parse(line).id);
    expect(ids).toHaveLength(refused.length + calls.length);
    expect(new Set(ids)).toEqual(new Set([...refused, ...calls].map((m) => m.id)));
  });

  // On Windows a write to stdout blocks until the client reads.
  test.skipIf(process.platform === "win32")("makes the command exit with 1", async () => {
    const child = spawn(process.execPath, [MAIN, nowhere.href], { env: { ...process.env, BOARD_TOKEN: TOKEN }, stdio: ["pipe", "pipe", "pipe"] });
    opened.push(() => child.kill("SIGKILL"));
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdin.on("error", () => {});
    const lines = `${JSON.stringify({ id: "x".repeat(1000) })}\n`.repeat(1000);
    for (const _ of range(50)) child.stdin.write(lines);
    expect(await new Promise((r) => child.on("exit", r))).toBe(1);
    expect(err).toBe("caravanserai-stdio: the client left 32 MiB of errors unread\n");
  });

  for (const [name, runtime] of RUNTIMES) {
    test(`of stderr still gets every answer, and the command ends, run by ${name}`, async () => {
      const { url } = fake(() => new Response("", { status: 500 }));
      const child = unheard(runtime, url);
      let answers = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        for (const byte of chunk) if (byte === 0x0a) answers++;
      });
      const ended = new Promise((r) => child.on("exit", r));
      for (let sent = 0; sent < 6_000; sent += 500) {
        child.stdin.write(range(500).map((id) => `${JSON.stringify(request(sent + id))}\n`).join(""));
        for (const from = Date.now(); answers < sent + 500; await Bun.sleep(5)) if (Date.now() - from > 30_000) throw new Error(`${answers} answers came for ${sent + 500} calls`);
      }
      child.stdin.end();
      // On Windows the command can only end itself by force, and that is an exit with 1.
      expect(await Promise.race([ended, Bun.sleep(30_000).then(() => "still there")])).toBe(process.platform === "win32" ? 1 : 0);
    });
  }
});

describe("an answer that comes as an event stream", () => {
  const stream = (...parts: string[]) => {
    const body = new ReadableStream({
      async start(c) {
        for (const part of parts) {
          c.enqueue(new TextEncoder().encode(part));
          await Bun.sleep(20);
        }
        c.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  };
  const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };

  test("is read event by event, with what the server sends before it", async () => {
    const answer = '{"jsonrpc":"2.0","id":1,\ndata: "result":{"text":"ß"}}';
    const { url } = fake(() => stream("id: 1\ndata:\n\n: comment\r\n\r\nevent: mess", `age\ndata: ${JSON.stringify(progress)}\r\n\r`, `\ndata: ${answer}\n`, "\n"));
    const b = start(url);
    await b.send(request(1));
    expect(await b.next()).toEqual(progress);
    expect(await b.next()).toEqual({ jsonrpc: "2.0", id: 1, result: { text: "ß" } });
    expect(await b.end()).toEqual({ code: 0, rest: [], err: "" });
  });

  test("is read with each kind of line end, cut anywhere", async () => {
    for (const end of ["\n", "\r\n", "\r"]) {
      const text = [`data: ${JSON.stringify(progress)}`, "", "data: one", "data: two", "", ""].join(end);
      for (const size of [1, 2, 3, text.length]) {
        const answer = {
          setEncoding: () => {},
          async *[Symbol.asyncIterator]() {
            for (let at = 0; at < text.length; at += size) yield text.slice(at, at + size);
          },
        };
        const events: string[] = [];
        for await (const event of eventsOf(answer as unknown as IncomingMessage, () => {})) events.push(event);
        expect(events).toEqual([JSON.stringify(progress), "one\ntwo"]);
      }
    }
  });

  test("gives the answer at once when lines end with a CR, though the stream stays open", async () => {
    const answer = { jsonrpc: "2.0", id: 1, result: {} };
    const { url } = fake(() => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(answer)}\r\r`)) }), { headers: { "content-type": "text/event-stream" } }));
    const b = start(url);
    await b.send(request(1));
    expect(await b.next()).toEqual(answer);
    expect(await b.end()).toEqual({ code: 0, rest: [], err: "" });
  });

  /** The bridge in this process, with a client that reads only when told to. */
  function unread(answer: () => Response, idleMs?: number) {
    const { url, seen } = fake((s) => (s.message.id === undefined ? new Response(null, { status: 202 }) : answer()));
    const input = new PassThrough();
    const output = new PassThrough({ highWaterMark: 1 });
    const token = { remedy: "", read: () => TOKEN, again: () => undefined };
    const over = bridge({ url: new URL(url), bearer: TOKEN, token, input, output, log: () => {}, idleMs });
    return {
      send: (message: unknown) => void input.write(`${JSON.stringify(message)}\n`),
      async sent(count: number) {
        while (seen.length < count) await Bun.sleep(10);
      },
      /** Wait until a message waits for the client. */
      async written() {
        while (output.readableLength === 0) await Bun.sleep(10);
      },
      async read() {
        let text = "";
        output.on("data", (chunk) => (text += chunk));
        const all = new Promise((r) => output.on("end", r));
        input.end();
        await over;
        output.end();
        await all;
        return text.trimEnd().split("\n").map((l) => JSON.parse(l) as Json);
      },
    };
  }
  const before = `data: ${JSON.stringify(progress)}\n\n`;
  const last = `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })}\n\n`;

  test("does not go to a client that canceled the call while it was slow to read", async () => {
    const b = unread(() => stream(before + last));
    b.send(request(1));
    await b.written();
    b.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    await b.sent(2);
    expect(await b.read()).toEqual([progress]);
  });

  test("still goes to a client that was slow to read for longer than the board may be silent", async () => {
    const b = unread(() => {
      const body = new ReadableStream({
        async start(c) {
          c.enqueue(new TextEncoder().encode(before));
          await Bun.sleep(500);
          c.enqueue(new TextEncoder().encode(last));
          c.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }, 3_000);
    b.send(request(1));
    await b.written();
    await Bun.sleep(3_500);
    expect(await b.read()).toEqual([progress, { jsonrpc: "2.0", id: 1, result: {} }]);
  });

  test("and ends without the answer is an error", async () => {
    const { url, seen } = fake(() => stream(`data: ${JSON.stringify(progress)}\n\n`, 'data: {"jsonrpc":"2.0","id":1,"result":{}}'));
    const b = start(url);
    await b.send(request(1));
    expect(await b.next()).toEqual(progress);
    const { error } = await b.next();
    expect(error.message).toContain("same message_id");
    expect((await b.end()).rest).toEqual([]);
    expect(seen).toHaveLength(1);
  });
});

describe("what goes wrong becomes an error that says what to do", () => {
  /** The bridge's answer to one request, the `lines` it logged, and how often the server was asked. */
  async function failure(answer: (seen: Seen) => Response | Promise<Response>, options?: Options, lines = 1) {
    const { url, seen } = fake(answer);
    const b = start(url, options);
    await b.send(request("call"));
    const reply = await b.next();
    const { code, rest, err } = await b.end();
    expect(reply).toMatchObject({ jsonrpc: "2.0", id: "call", error: { code: -32603 } });
    expect([code, rest]).toEqual([0, []]);
    expect(err).toMatch(/^(caravanserai-stdio: .+\n)+$/);
    expect(err.trimEnd().split("\n")).toHaveLength(lines);
    expect(err + JSON.stringify(reply)).not.toContain(TOKEN);
    return { message: reply.error.message as string, data: reply.error.data as Json, err, asked: seen.length };
  }

  test("a board that has moved, with the new home", async () => {
    const home = "https://new.example.com/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const moved = mcpHandler({ host: { moved: () => home } as never, board: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E", authenticate: () => "alice" });
    const { message, data, asked } = await failure((s) => moved(new Request("http://x/mcp", { method: "POST", body: s.text })));
    expect(message).toContain(home);
    expect(data).toEqual({ error: "moved", status: 409, home });
    expect(asked).toBe(1);
  });

  test("a redirect, which the token never follows", async () => {
    const other = fake((s) => ok(s));
    for (const status of [301, 302, 307, 308]) {
      const { message, asked } = await failure(() => new Response(null, { status, headers: { location: other.url } }));
      expect(message).toContain("redirect");
      expect(asked).toBe(1);
    }
    expect(other.seen).toEqual([]);
  });

  test("a refused token, which is tried again only when the file has another one", async () => {
    const refuse = () => Response.json({ error: "unauthenticated" }, { status: 401 });
    const byVariable = await failure(refuse, { args: ["--token-env", "BOARD_AUTH"], env: { BOARD_AUTH: TOKEN } });
    expect(byVariable.asked).toBe(1);
    expect(byVariable.message).toContain("BOARD_AUTH");
    const file = tokenFile(TOKEN);
    const args = ["--token-file", file];
    expect((await failure(refuse, { args, env: {} })).asked).toBe(1);
    // The file changes while the board is refusing, to one that it refuses too.
    let tries = 0;
    const { asked } = await failure(
      () => {
        tokenFile(`${TOKEN}-${++tries}`, file);
        return refuse();
      },
      { args, env: {} },
    );
    expect(asked).toBe(2);
  });

  test("a refused token when the file cannot be used any more, with the reason but not the path", async () => {
    const file = tokenFile(TOKEN);
    const cases: [change: () => void, says: string][] = [
      [() => writeFileSync(file, ""), "is empty"],
      [() => writeFileSync(file, "made-up-1 made-up-2"), "more than one token"],
      [() => rmSync(file), "ENOENT"],
    ];
    // Windows has no such modes.
    if (process.platform !== "win32") cases.push([() => chmodSync(file, 0o644), "open to other users"]);
    for (const [change, says] of cases) {
      rmSync(file, { force: true });
      tokenFile(TOKEN, file);
      const { message, data, err, asked } = await failure(
        () => {
          change();
          return Response.json({ error: "unauthenticated" }, { status: 401 });
        },
        { args: ["--token-file", file], env: {} },
        2,
      );
      expect(message).toContain("HTTP 401");
      expect(message).toContain(says);
      expect(message).not.toContain("Put a good one");
      expect(message + err).not.toContain("made-up");
      expect(message).not.toContain("alice.token");
      expect(data).toEqual({ error: "unauthenticated", status: 401 });
      expect(asked).toBe(1);
    }
  });

  test("an HTTP error, with what the server said about the message", async () => {
    for (const [status, body, says] of [
      [404, "Not Found", "URL"],
      [413, JSON.stringify({ error: "too_large" }), "large"],
      [503, "", "same message_id"],
      [400, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Unsupported protocol version" } }), "Unsupported protocol version"],
    ] as const) {
      const { message, data, asked } = await failure(() => new Response(body, { status }));
      expect(message).toContain(`HTTP ${status}`);
      expect(message).toContain(says);
      expect(data.status).toBe(status);
      expect(asked).toBe(1);
    }
  });

  test("an answer that is none", async () => {
    const json = (body: unknown) => Response.json(body);
    for (const answer of [
      () => new Response("<h1>Sign in</h1>", { headers: { "content-type": "text/html" } }),
      () => new Response("{", { headers: { "content-type": "application/json" } }),
      () => new Response(null, { status: 202 }),
      () => json({ jsonrpc: "2.0", id: "other", result: {} }),
      () => json({ jsonrpc: "2.0", result: {} }),
      () => json({ jsonrpc: "2.0", id: "call" }),
      () => json({ jsonrpc: "2.0", id: "call", result: null }),
      () => json({ jsonrpc: "2.0", id: "call", result: "done" }),
      () => json([{ jsonrpc: "2.0", id: "call", result: {} }]),
      () => json(null),
    ]) {
      expect((await failure(answer)).asked).toBe(1);
    }
  });

  test("an answer that is an error of the server's own goes through as it is", async () => {
    const error = { code: -32601, message: "Method not found" };
    for (const status of [200, 400]) {
      const { url } = fake((s) => Response.json({ jsonrpc: "2.0", id: s.message.id, error }, { status }));
      const b = start(url);
      await b.send(request(1, "nothing"));
      expect(await b.next()).toEqual({ jsonrpc: "2.0", id: 1, error });
    }
  });

  test("a connection that breaks after the call was sent, which is not sent again", async () => {
    for (const [reply, runtime] of ["", "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n{"].flatMap((r) => RUNTIMES.map(([, path]) => [r, path] as const))) {
      let calls = 0;
      const server = createServer((socket) => {
        let got = "";
        socket.on("error", () => {});
        socket.on("data", (chunk) => {
          got += chunk;
          if (!got.includes('"ping"')) return;
          calls++;
          socket.end(reply);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      opened.push(() => server.close());
      const b = start(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, { runtime });
      await b.send(request(1));
      const { id, error } = await b.next();
      expect(id).toBe(1);
      expect(error.message).toContain("same message_id");
      expect((await b.end()).code).toBe(0);
      expect(calls).toBe(1);
    }
  });

  test("a server that is not there", async () => {
    const { url } = fake(() => new Response());
    await opened.pop()!();
    const b = start(url);
    await b.send(request(1));
    const { error } = await b.next();
    expect(error.message).toContain("Nothing was sent");
    expect(error.message).toContain(new URL(url).origin);
    expect(error.data).toEqual({ error: "unreachable" });
    expect((await b.end()).code).toBe(0);
  });

  test("no answer in time, and an input that ends before the answer", async () => {
    const { url } = fake(() => new Promise<Response>(() => {}));
    const token = { remedy: "", read: () => TOKEN, again: () => undefined };
    for (const limits of [{ idleMs: 200, drainMs: 60_000 }, { idleMs: 60_000, drainMs: 200 }]) {
      const input = new PassThrough();
      const output = new PassThrough();
      const log: string[] = [];
      input.end(`${JSON.stringify(request(1))}\n`);
      await bridge({ url: new URL(url), bearer: TOKEN, token, input, output, log: (line) => log.push(line), ...limits });
      const lines = String(output.read()).trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ id: 1, error: { code: -32603, message: expect.stringContaining("same message_id") } });
      expect(log).toHaveLength(1);
    }
  });
});

test("the proxy the environment names is for an https board on another machine only", async () => {
  const { url, seen } = fake((s) => ok(s));
  const proxied: string[] = [];
  const proxy = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      proxied.push(String(chunk).split("\r\n")[0]!);
      socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n");
    });
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  opened.push(() => proxy.close());
  const at = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  for (const [, runtime] of RUNTIMES) {
    const env = { BOARD_TOKEN: TOKEN, HTTP_PROXY: at, http_proxy: at, HTTPS_PROXY: at, https_proxy: at, NO_PROXY: "", no_proxy: "", NODE_USE_ENV_PROXY: "1" };
    const b = start(url, { runtime, env });
    await b.send(request(1));
    expect(await b.next()).toMatchObject({ id: 1, result: {} });
    // This port has no TLS, so the call fails, but not at the proxy.
    const secure = start(url.replace("http:", "https:"), { runtime, env });
    await secure.send(request(1));
    expect(await secure.next()).toMatchObject({ id: 1, error: {} });
    expect(proxied).toEqual([]);

    // An older Node would go to the network.
    if (runtime === NODE && !NODE_PROXIES) continue;
    const away = start("https://boards.example.com/mcp", { runtime, env });
    await away.send(request(1));
    expect((await away.next()).error.message).toContain("Nothing was sent");
    expect(proxied.splice(0)).toEqual(["CONNECT boards.example.com:443 HTTP/1.1"]);
  }
  expect(seen).toHaveLength(RUNTIMES.length);
});

test.each(["opens no tunnel", "opens one that leads nowhere"])("a proxy that %s does not keep a call that the client cancels, nor the connection", async (how) => {
  for (const [, runtime] of RUNTIMES) {
    if (runtime === NODE && !NODE_PROXIES) continue;
    let tunnels = 0;
    let closed = 0;
    const proxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("close", () => closed++);
      socket.once("data", () => {
        tunnels++;
        if (how !== "opens no tunnel") socket.write("HTTP/1.1 200 OK\r\n\r\n");
      });
      opened.push(() => socket.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    opened.push(() => proxy.close());
    const at = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const b = start("https://boards.example.com/mcp", { runtime, env: { BOARD_TOKEN: TOKEN, HTTPS_PROXY: at, https_proxy: at, NO_PROXY: "", no_proxy: "" } });
    const come = async (count: number) => {
      for (const from = Date.now(); tunnels < count; await Bun.sleep(10)) if (Date.now() - from > 30_000) throw new Error(`${tunnels} calls came to the proxy, not ${count}`);
    };
    await b.send(...Array.from({ length: MAX_OPEN }, (_, id) => request(id)));
    await come(MAX_OPEN);
    // The board is told in the place that the call leaves.
    await b.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } });
    await come(MAX_OPEN + 1);
    for (const from = Date.now(); closed < 1; await Bun.sleep(10)) if (Date.now() - from > 30_000) throw new Error("the connection of the canceled call is still open");
    expect(closed).toBe(1);
  }
});

test("a message is written only when the client has taken the one before", async () => {
  const { url } = fake((s) => ok(s));
  let under = 0;
  let most = 0;
  const got: number[] = [];
  const output = new (class extends PassThrough {
    override write(...[text, done]: any[]): boolean {
      most = Math.max(most, ++under);
      setTimeout(() => {
        under--;
        for (const line of String(text).trimEnd().split("\n")) got.push(JSON.parse(line).id);
        done();
      }, 5);
      return true;
    }
  })();
  const token = { remedy: "", read: () => TOKEN, again: () => undefined };
  async function* input() {
    yield Buffer.from(range(20).map((id) => `${JSON.stringify(request(id))}\n`).join(""));
  }
  await bridge({ url: new URL(url), bearer: TOKEN, token, input: input(), output, log: () => {} });
  expect(most).toBe(1);
  expect(got.sort((x, y) => x - y)).toEqual(range(20));
});

describe("the end of the bridge", () => {
  for (const [name, runtime] of RUNTIMES) {
    test(`comes with the end of its input, after the answers under way, run by ${name}`, async () => {
      const { url } = fake(async (s) => {
        await Bun.sleep(300);
        return ok(s, { text: "x".repeat(3_000_000) });
      });
      const b = start(url, { runtime });
      await b.send(request(1), request(2));
      const { code, rest, err } = await b.end();
      expect([code, err]).toEqual([0, ""]);
      expect(rest.map((m) => [m.id, m.result.text.length]).sort()).toEqual([
        [1, 3_000_000],
        [2, 3_000_000],
      ]);
    });

    test(`comes after every line for stderr, run by ${name}`, async () => {
      const { url } = fake(() => new Response("", { status: 500 }));
      const b = start(url, { runtime });
      await b.send(...Array.from({ length: 200 }, (_, id) => request(id)));
      const { code, rest, err } = await b.end();
      expect([code, rest.length]).toEqual([0, 200]);
      expect(err.trimEnd().split("\n")).toHaveLength(200);
    });

    test(`has exit code 0 when the client closes its output while calls fail, run by ${name}`, async () => {
      const { url } = fake(() => new Response("", { status: 500 }));
      const codes = await Promise.all(
        range(8).map(async () => {
          const b = start(url, { runtime });
          await b.send(...range(1_000).map((id) => request(id)));
          await b.next();
          await b.closeOutput();
          return (await b.ended()).code;
        }),
      );
      expect(codes).toEqual(range(8).map(() => 0));
    });

    test(`is quiet when the client closes its output, run by ${name}`, async () => {
      const { url } = fake((s) => ok(s, { text: "x".repeat(1_000_000) }));
      const b = start(url, { runtime });
      await b.send(request(1));
      await b.next();
      await b.closeOutput();
      await b.send(request(2)).catch(() => {});
      expect(await b.ended()).toEqual({ code: 0, err: "" });
    });
  }

  test("sends no call any more, and drops those under way", async () => {
    let dropped = 0;
    const { url, seen } = fake((_, req) => new Promise<Response>(() => void req.signal.addEventListener("abort", () => dropped++)));
    const input = new PassThrough();
    const send = (...messages: unknown[]) => void input.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(""));
    const output = new PassThrough();
    const end = new AbortController();
    const over = bridge({ url: new URL(url), bearer: TOKEN, token: { remedy: "", read: () => TOKEN, again: () => undefined }, input, output, log: () => {}, signal: end.signal });
    send(...range(MAX_OPEN + 5).map((id) => request(id)));
    while (seen.length < MAX_OPEN) await Bun.sleep(5);
    end.abort();
    send(request("late"), { jsonrpc: "2.0", method: "notifications/x" });
    await over;
    while (dropped < MAX_OPEN) await Bun.sleep(5);
    await Bun.sleep(100);
    expect(seen).toHaveLength(MAX_OPEN);
    expect(output.read()).toBeNull();
  });

  // Windows has no signal to send another process: there `kill` ends it at once.
  for (const [name, runtime] of RUNTIMES) {
    /** Sends a call after the signal. Gives how long the command still lived after that. */
    const signalled = async () => {
      let dropped = false;
      const { url, seen } = fake((s, req) => {
        if (s.message.method === "fail") return new Response("", { status: 500 });
        req.signal.addEventListener("abort", () => (dropped = true));
        return new Promise<Response>(() => {});
      });
      const child = unheard(runtime, url);
      child.stdin.on("error", () => {});
      const send = (messages: unknown[]) => void child.stdin.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(""));
      let answers = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        for (const byte of chunk) if (byte === 0x0a) answers++;
      });
      // Enough lines of the log that the pipe and what may wait are full.
      const failing = 6_000;
      for (let sent = 0; sent < failing; sent += 500) {
        send(range(500).map((id) => request(sent + id, "fail")));
        while (answers < sent + 500) await Bun.sleep(5);
      }
      send([request("hangs")]);
      while (seen.length < failing + 1) await Bun.sleep(5);
      const over = new Promise<{ code: number | null; at: number }>((r) => child.on("exit", (code) => r({ code, at: Date.now() })));
      const from = Date.now();
      child.kill("SIGTERM");
      // The command drops its calls when the signal arrives, and then still waits for stderr.
      while (!dropped) await Bun.sleep(5);
      send([request("late")]);
      const late = Date.now();
      const { code, at } = await over;
      expect(code).toBe(0);
      expect(at - from).toBeGreaterThan(900);
      expect(seen.at(-1)!.message.id).toBe("hangs");
      return at - late;
    };
    test.skipIf(process.platform === "win32")(`sends no call after a signal, also while the client does not read stderr, run by ${name}`, async () => {
      // The command drops its calls at the signal, and not only because it ends. A test that stood still sees both at once, or sends its call to a command that has ended: again, then.
      // Also when the command seems to have lived long: a test that stood still after its call may not have seen the call arrive.
      let lived = 0;
      for (let tries = 0; (lived <= 300 || lived >= 2_000) && tries < 5; tries++) lived = await signalled();
      expect(lived).toBeGreaterThan(300);
      expect(lived).toBeLessThan(2_000);
    });
  }

  test("has exit code 0 right after a name that cannot be looked up", async () => {
    for (const [, runtime] of RUNTIMES) {
      const b = start("https://boards.invalid/mcp", { runtime });
      await b.send(request(1));
      const { code, rest } = await b.end();
      expect(rest).toMatchObject([{ id: 1, error: { message: expect.stringContaining("cannot connect to https://boards.invalid") } }]);
      expect(code).toBe(0);
    }
  });

  // Windows cannot open a directory, and to Node one is an empty input.
  test.skipIf(process.platform === "win32")("comes with one line when its input cannot be read", async () => {
    const directory = openSync(scratch(), "r");
    const child = Bun.spawn([process.execPath, MAIN, "http://127.0.0.1:1/mcp"], { env: { ...process.env, BOARD_TOKEN: TOKEN }, stdin: directory, stdout: "pipe", stderr: "pipe" });
    closeSync(directory);
    expect(await new Response(child.stderr).text()).toBe("caravanserai-stdio: stdin cannot be read (EISDIR)\n");
    expect(await child.exited).toBe(1);
  });

  // Windows has no signal to send another process: there `kill` ends it at once.
  test.skipIf(process.platform === "win32")("comes with SIGINT and SIGTERM, also while a call is under way", async () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const { url, seen } = fake(() => new Promise<Response>(() => {}));
      const b = start(url);
      await b.send(request(1));
      while (seen.length === 0) await Bun.sleep(10);
      b.child.kill(signal);
      expect(await b.ended()).toEqual({ code: 0, err: "" });
    }
  });
});

describe("the command line of the bridge", () => {
  const URL_GIVEN = "https://boards.example.com/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E/mcp";

  test("has help on stdout", async () => {
    for (const flag of ["--help", "-h"]) {
      const { code, out, err } = await run([flag]);
      expect([code, err]).toEqual([0, ""]);
      for (const part of ["caravanserai-stdio <url>", "--token-file", "--token-env", "BOARD_TOKEN"]) expect(out).toContain(part);
    }
  });

  test("is refused with exit code 2 when it is wrong, and nothing given is repeated", async () => {
    const secret = "made-up-value";
    for (const args of [
      [],
      [URL_GIVEN, secret],
      [URL_GIVEN, "--token", secret],
      [URL_GIVEN, `--token=${secret}`],
      [URL_GIVEN, `--${secret}`],
      [URL_GIVEN, `-${secret}`],
      [URL_GIVEN, "--token-file"],
      [URL_GIVEN, "--token-file="],
      [URL_GIVEN, "--token-file", "a", "--token-file", secret],
      [URL_GIVEN, "--token-file", secret, "--token-env", "BOARD_TOKEN"],
      [URL_GIVEN, "--token-env", "made-up.value"],
      [`http://${secret}.example.com/mcp`],
      [`https://alice:${secret}@boards.example.com/mcp`],
    ]) {
      const { code, out, err } = await run(args, { BOARD_TOKEN: TOKEN });
      expect([args, code, out]).toEqual([args, 2, ""]);
      expect(err).toMatch(/^caravanserai-stdio: .+\n$/);
      expect(err).not.toContain("made-up");
    }
    expect((await run([URL_GIVEN, "--token", secret])).err).toContain("--token-file");
  });

  test("with a token that cannot be read exits with 1 and says which", async () => {
    const dir = scratch();
    const file = (name: string, text: string) => tokenFile(text, join(dir, name));
    for (const [args, env, says] of [
      [[], {}, "BOARD_TOKEN"],
      [[], { BOARD_TOKEN: " " }, "BOARD_TOKEN"],
      [["--token-env", "BOARD_AUTH"], { BOARD_TOKEN: TOKEN }, "BOARD_AUTH"],
      // A token in the place of the path, one of them too long for a file name.
      [["--token-file", "made-up-token"], {}, "ENOENT"],
      [["--token-file", `made-up-${"x".repeat(1000)}`], {}, "--token-file"],
      [["--token-file", `${file("held", TOKEN)}/made-up`], {}, "--token-file"],
      [["--token-file", file("empty", "")], {}, "empty"],
      [["--token-file", file("two", "Bearer made-up")], {}, "more than one"],
      [["--token-file", file("odd", "made-up-ß")], {}, "characters"],
    ] as [string[], Record<string, string>, string][]) {
      const { code, out, err } = await run([URL_GIVEN, ...args], env);
      expect([args, code, out]).toEqual([args, 1, ""]);
      expect(err).toMatch(/^caravanserai-stdio: .+\n$/);
      expect(err).toContain(says);
      expect(err).not.toContain("made-up");
    }
  });

  // Windows has no such modes.
  test.skipIf(process.platform === "win32")("refuses a token file that other users can open", async () => {
    const file = tokenFile(TOKEN);
    for (const mode of [0o644, 0o640, 0o604]) {
      chmodSync(file, mode);
      const { code, err } = await run([URL_GIVEN, "--token-file", file]);
      expect(code).toBe(1);
      expect(err).toContain(`chmod 600 ${file}`);
    }
    chmodSync(file, 0o600);
    expect((await run([URL_GIVEN, "--token-file", file])).code).toBe(0);
  });

  test("takes a board's URL over https, or over http on this machine", () => {
    for (const url of [URL_GIVEN, "https://127.0.0.1:8443/mcp", "http://127.0.0.1:8787/mcp", "http://[::1]:8787/mcp", "http://localhost/mcp", "HTTP://LOCALHOST/mcp"]) {
      expect(boardUrl(url).href).toBe(new URL(url).href);
    }
    for (const url of [
      "",
      "boards.example.com/mcp",
      "http://boards.example.com/mcp",
      "http://127.0.0.1.example.com/mcp",
      "http://localhost.example.com/mcp",
      "http://127.0.0.1@boards.example.com/mcp",
      "http://0.0.0.0/mcp",
      "ws://localhost/mcp",
      "file:///mcp",
      "https://alice@boards.example.com/mcp",
      "https://:secret@boards.example.com/mcp",
      "caravanserai:1/01JF3Q2Z8X5V7W9Y0A1B2C3D4E",
    ]) {
      expect(() => boardUrl(url), url).toThrow();
    }
  });
});

test("the source needs nothing but Node: its own modules, no Bun, and syntax that Node can strip", () => {
  const files = readdirSync(SOURCE).map((name) => join(SOURCE, name));
  expect(files).toContain(MAIN);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const imports = ts.preProcessFile(text).importedFiles.map((i) => i.fileName);
    expect(imports.filter((path) => !/^(node:[a-z_/]+|\.\/\w+\.ts)$/.test(path))).toEqual([]);
    expect(text).not.toMatch(/\bBun\.|\bimport\.meta\b|\brequire\(/);
  }
  const { options } = ts.convertCompilerOptionsFromJson(ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile).config.compilerOptions, ROOT);
  const program = ts.createProgram(files, { ...options, erasableSyntaxOnly: true, verbatimModuleSyntax: true });
  expect(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
});
