// The parts a child process cannot show: every rule for an address, a set-up
// that fails half way, and a missing board core.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hashToken } from "@caravanserai/standalone";
import { publicOrigin } from "../src/address";
import { createSetup } from "../src/commands/init";
import { isLoopback } from "../src/commands/serve";
import { startServer } from "../src/server";
import { loadSetup } from "../src/setup";
import { readWasm } from "../src/wasm";
import { built, cleanUp, scratch } from "./run";

setDefaultTimeout(60_000);
afterEach(cleanUp);

describe("a public address", () => {
  // The cases of is_home_locator (crates/core/src/envelope.rs), and what a URL parser would change.
  test("is an https origin, kept in the one form a URL has", () => {
    for (const [given, kept] of [
      ["https://a.example", "https://a.example"],
      ["https://a.example/", "https://a.example"],
      ["https://A.Example:443", "https://a.example"],
      ["https://a.example:65535", "https://a.example:65535"],
      ["https://127.0.0.1:8787", "https://127.0.0.1:8787"],
      ["https://[::1]:8443", "https://[::1]:8443"],
    ] as const) {
      expect(publicOrigin(given)).toBe(kept);
    }
  });

  test("is refused when a home locator cannot have it, or a URL parser reads another host", () => {
    for (const bad of [
      "",
      "a.example",
      "http://a.example",
      "iroh:ed25519:AAAA",
      "https://",
      "https://a.example:",
      "https://a.example:0",
      "https://a.example:65536",
      "https://a.example:http",
      "https://a.example:1:2",
      "https://:443",
      "https://[::1",
      "https://[]:1",
      "https://[::1]x",
      "https://a]b",
      "https://u@a.example",
      "https://a.example/boards",
      "https://a.example//",
      "https://a.example?x=1",
      "https://a.example#x",
      "https://a.example ",
      "https://a\t.example",
      "https://b\u00fccher.example",
      "https://a%2eexample",
      "https://a\\b",
      "https://1",
    ]) {
      expect(() => publicOrigin(bad), bad).toThrow();
    }
  });
});

test("only an address of this machine alone is loopback", () => {
  for (const host of ["127.0.0.1", "127.1.2.3", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "127.1", "localhost", "LOCALHOST"]) expect(isLoopback(host), host).toBe(true);
  for (const host of ["0.0.0.0", "::", "::2", "::ffff:192.168.1.2", "fe80::1", "192.168.1.2", "127.example.com", "127.0.0.1.example.com", "localhost.example.com"]) expect(isLoopback(host), host).toBe(false);
});

test("a missing board core is an error with the command that builds it", () => {
  expect(() => readWasm(pathToFileURL(join(scratch(), "none.wasm")))).toThrow("cargo build --locked -p caravanserai-core-wasm --target wasm32-unknown-unknown --release");
});

describe.skipIf(!built)("a set-up", () => {
  test("that fails half way leaves nothing behind, so it can be tried again", async () => {
    const root = scratch();
    const fresh = join(root, "a", "b");
    await expect(createSetup(fresh, undefined, new Uint8Array([1, 2, 3]))).rejects.toThrow("cannot set up");
    expect(readdirSync(root)).toEqual([]);

    writeFileSync(join(root, "notes.txt"), "mine");
    await expect(createSetup(root, "https://a.example", new Uint8Array([1, 2, 3]))).rejects.toThrow("cannot set up");
    expect(readdirSync(root)).toEqual(["notes.txt"]);
    expect(await createSetup(root, "https://a.example", readWasm())).toHaveProperty("ticket", expect.stringContaining("caravanserai:1/"));
    expect(existsSync(join(root, "init.unfinished"))).toBe(false);
  });

  // What serve says about each is one line: cli.test.ts looks at that.
  test("with a bad file is refused with its path and the reason, and nothing from a token list", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const secret = "made-up-secret-pasted-by-mistake";
    for (const [name, text, says] of [
      ["tokens.json", `[{"agent":"alice","sha256":"${secret}"}]`, "sha256"],
      ["tokens.json", `[{"agent":"alice","${secret}":1}]`, "unknown member"],
      ["tokens.json", `[\n"${secret}`, "line 2"],
      ["tokens.json", "\ufeff[]", "byte order mark"],
      ["tokens.json", new Uint8Array([0xff, 0xfe, 0x5b, 0]), "UTF-8"],
      ["board.json", '{"edges":[],"edge":[]}', "config.edge"],
      ["board.json", "{", "JSON"],
      ["server.json", '{"address":"https://a.example"}', "unknown member"],
      ["server.json", '{"url":"http://a.example"}', "https://"],
      ["server.json", '{"url":1}', "string"],
      ["server.json", '{"url":"https://a.example","url":"https://b.example"}', "twice"],
      ["server.json", "[]", "object"],
      ["server.json", "{", "JSON"],
    ] as const) {
      const path = join(dir, name);
      const good = readFileSync(path);
      writeFileSync(path, text);
      let message = "";
      try {
        loadSetup(dir);
      } catch (e) {
        message = (e as Error).message;
      }
      writeFileSync(path, good);
      expect(message).toStartWith(path);
      expect(message).toContain(says);
      expect(message).not.toContain("\n");
      expect(message).not.toContain(secret);
    }
    expect(loadSetup(dir).tokens).toEqual([]);
  });

  // The clean stop on every system, Windows included, where no test can send the signal that starts it.
  test("is served until the server is stopped, and can then be served again", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    for (let i = 0; i < 2; i++) {
      const server = await startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {} });
      const home = `${server.origin}/boards/${server.boards[0]}/home`;
      expect((await fetch(home)).status).toBe(200);
      await server.stop();
      await expect(fetch(home)).rejects.toThrow();
      expect(readdirSync(join(dir, "boards")).filter((f) => f.endsWith("-journal"))).toEqual([]);
    }
  });

  test("is served to the last answer: a request that is still coming in when the server stops gets one", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const server = await startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {} });
    const socket = connect(Number(new URL(server.origin).port), "127.0.0.1");
    let answer = "";
    socket.on("data", (bytes) => (answer += bytes));
    const over = new Promise((done) => socket.on("close", done));
    socket.on("error", () => {});
    socket.write(`POST /boards/${server.boards[0]}/mcp HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{`);
    // The server is in this process, so it has the first half by then.
    await Bun.sleep(300);
    const stopped = server.stop();
    await Bun.sleep(300);
    socket.write("}");
    await Promise.all([over, stopped]);
    expect(answer).toStartWith("HTTP/1.1 401");
  });

  test("is served to the last write: one that is still coming in when the server stops is made, with a wake stream open", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const token = "made-up-token-of-alice";
    writeFileSync(join(dir, "tokens.json"), JSON.stringify([{ agent: "alice", sha256: await hashToken(token) }]));
    const start = () => startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {} });
    const server = await start();
    const board = server.boards[0]!;
    const stream = new WebSocket(`${server.origin.replace("http", "ws")}/boards/${board}/partyline/wake/alice?v=1&token=${token}`);
    await new Promise((r) => (stream.onmessage = r));

    const envelope = { v: 1, board, message_id: "m1", recipient: "bob", kind: "assign", payload: { task: "Count the pages." } };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: { envelope } } });
    const socket = connect(Number(new URL(server.origin).port), "127.0.0.1");
    let answer = "";
    socket.on("data", (bytes) => (answer += bytes));
    const over = new Promise((done) => socket.on("close", done));
    socket.on("error", () => {});
    const headers = [`Host: a`, `Authorization: Bearer ${token}`, "Content-Type: application/json", "Accept: application/json, text/event-stream", "Connection: close", `Content-Length: ${body.length}`];
    socket.write(`POST /boards/${board}/mcp HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n${body.slice(0, 20)}`);
    await Bun.sleep(300);
    const stopped = server.stop();
    await Bun.sleep(300);
    socket.write(body.slice(20));
    await Promise.all([over, stopped]);
    expect(answer).toStartWith("HTTP/1.1 200");
    expect(answer).toContain('"seq":1');
  });

  test("answers a request whose Host header makes no URL with a fixed 400", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const server = await startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {} });
    const socket = connect(Number(new URL(server.origin).port), "127.0.0.1");
    let answer = "";
    socket.on("data", (bytes) => (answer += bytes));
    socket.on("error", () => {});
    const over = new Promise((done) => socket.on("close", done));
    socket.write(`GET /boards/${server.boards[0]}/home HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n`);
    await over;
    await server.stop();
    expect(answer).toStartWith("HTTP/1.1 400");
    expect(answer).toEndWith("\r\n\r\nbad request");
  });

  // A client that never sends the rest does not keep the server up.
  test("stops all the same when a request never comes in whole", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const server = await startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {} });
    const socket = connect(Number(new URL(server.origin).port), "127.0.0.1");
    const over = new Promise((done) => socket.on("close", done));
    socket.on("error", () => {});
    socket.write(`POST /boards/${server.boards[0]}/mcp HTTP/1.1\r\nHost: a\r\nContent-Length: 2\r\n\r\n{`);
    await Bun.sleep(300);
    const asked = performance.now();
    await server.stop();
    await over;
    // 2 seconds for the request and 2 for the last answers, and room for a slow machine.
    expect(performance.now() - asked).toBeLessThan(15_000);
    await expect(fetch(`${server.origin}/boards/${server.boards[0]}/home`)).rejects.toThrow();
  });
});
