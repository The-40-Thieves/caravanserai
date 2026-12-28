// The parts a child process cannot show: every rule for an address, commands
// of two words, changes to a file that keep the rest of it, a set-up that
// fails half way, and a missing board core.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BoardHost } from "@caravanserai/core/host";
import { hashToken, standalonePolicy } from "@caravanserai/standalone";
import { publicOrigin } from "../src/address";
import { choose, type Command, parse } from "../src/args";
import { createSetup } from "../src/commands/init";
import { isLoopback } from "../src/commands/serve";
import { agentList, duration } from "../src/commands/values";
import { addEdges, changeTokens, editing, editItems, replaceFile, serverState } from "../src/edit";
import { COMMANDS } from "../src/main";
import { commandLine } from "../src/output";
import { startServer } from "../src/server";
import { loadSetup, readPolicy, readTokens, setupPaths } from "../src/setup";
import { onlyFor } from "../src/token-file";
import { readWasm } from "../src/wasm";
import { built, cleanUp, scratch, shown } from "./run";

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

describe("a command of two words", () => {
  const made = (name: string, least?: number): Command => ({ name, takes: "", most: 2, summary: `Does ${name}`, about: "", options: {}, run: async () => {}, ...(least !== undefined && { least }) });
  const commands = [made("init"), made("agent add", 1), made("agent list")];

  test("is found by its words, and the rest are its arguments", () => {
    expect(choose(commands, ["agent", "add", "bob", "list"])).toEqual({ command: commands[1]!, rest: ["bob", "list"] });
    expect(choose(commands, ["init", "agent"])).toEqual({ command: commands[0]!, rest: ["agent"] });
  });

  test("has help for its first word, which lists only its own", () => {
    for (const flag of ["--help", "-h"]) {
      const { help } = choose(commands, ["agent", flag]) as { help: string };
      expect(help).toContain("Does agent add");
      expect(help).toContain("Does agent list");
      expect(help).not.toContain("Does init");
    }
  });

  test("needs its second word, and the error repeats none that was given", () => {
    for (const argv of [["agent"], ["agent", "made-up-value"]]) expect(() => choose(commands, argv)).toThrow(/^agent takes add or list\. /);
    expect(() => choose(commands, ["made-up-value", "add"])).toThrow(/^no such command\. /);
  });

  test("says when an argument it needs is missing or empty", () => {
    for (const argv of [[], [""], ["", "dir"]]) expect(() => parse(commands[1]!, argv)).toThrow(/^an argument is missing\. /);
    expect(parse(commands[1]!, ["bob"])).toEqual({ positionals: ["bob"], options: {} });
    expect(parse(commands[1]!, ["--help"])).toBe("help");
  });
});

test("a command that a message prints is read as it was meant, also for an agent ID that starts with a dash", () => {
  for (const [name, positionals, options] of [
    ["token rotate", ["-bob", "/a b"], {}],
    ["token rotate", ["--id", "/a"], { id: "0123abcd" }],
    ["token revoke", ["-bob.x:y", "/a"], { id: "0123abcd" }],
    ["agent add", ["-h", "/a"], {}],
    ["agent add", ["bob", "/a"], {}],
    ["init", ["/a"], { url: "https://a.example" }],
  ] as [string, string[], Record<string, string>][]) {
    const chosen = choose(COMMANDS, shown(`run: ${commandLine(name, positionals, options)}`));
    if ("help" in chosen) throw new Error(`no command for ${name}`);
    expect(chosen.command.name).toBe(name);
    expect(parse(chosen.command, chosen.rest)).toEqual({ positionals, options });
  }
});

test("a list of rights is good only when it names the user, in either form, and nobody else but the system and administrators", () => {
  const list = (...who: string[]) => `D:PAI${who.map((one) => `(A;;FA;;;${one})`).join("")}`;
  const [user, admin] = ["S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-500"];
  // Windows writes LA for the Administrator of this machine, and the whole SID for the one of a domain.
  for (const [me, name] of [[user, user], [admin, "LA"], [admin, admin]] as const) {
    expect(onlyFor(list(name, "SY", "BA"), me), name).toBe(true);
    for (const other of ["WD", "BU", "S-1-5-21-1-2-3-1002", "S-1-5-21-4-5-6-500", name === "LA" ? admin : "LA"]) expect(onlyFor(list(name, "SY", "BA", other), me), `${name} ${other}`).toBe(false);
  }
  expect(onlyFor(list("SY", "BA"), "S-1-5-18")).toBe(true);
  expect(onlyFor(list("SY", "BA"), user)).toBe(false);
  expect(onlyFor(list("LA", "SY", "BA"), user)).toBe(false);
  // Open to what the folder passes on, or not a list of who may open it.
  for (const bad of ["D:AI(A;ID;FA;;;SY)", list(user).replace("D:PAI", "D:AI"), list(user).replace("(A;", "(D;"), "D:P", ""]) expect(onlyFor(bad, user), bad).toBe(false);
});

test("a time is a whole number of minutes, hours or days, and a list is agent IDs with commas between", () => {
  expect([duration("30m"), duration("12h"), duration("90d")]).toEqual([30 * 60_000, 12 * 3_600_000, 90 * 86_400_000]);
  for (const bad of ["0d", "00h", "1w", "-1h", "", "1", "1.5h", "1H", " 1h", "100000d"]) expect(duration(bad), bad).toBeUndefined();
  expect(agentList("alice")).toEqual(["alice"]);
  expect(agentList("alice,team/bob,alice")).toEqual(["alice", "team/bob"]);
  for (const bad of ["", "a,,b", "a,", "*", "@board", "a b", "a, b"]) expect(agentList(bad), bad).toBeUndefined();
});

describe("an edit of a list", () => {
  test("changes the entries it names and no other character", () => {
    const change = (text: string, member: string | undefined, changed: [number, string | undefined][], ...added: string[]) => editItems(text, member, new Map(changed), added);
    for (const [text, changed, added, after] of [
      ["[]", [], ["1"], "[\n  1\n]"],
      ["[]\r\n", [], ["1", "2"], "[\r\n  1,\r\n  2\r\n]\r\n"],
      ["[1]", [], ["2"], "[1,2]"],
      ["[ 1 ]", [], ["2"], "[ 1, 2 ]"],
      ["[1, 2]", [], ["3", "4"], "[1, 2, 3, 4]"],
      ["[\n  1,\n\n  2\n]\n", [], ["3"], "[\n  1,\n\n  2,\n\n  3\n]\n"],
      ["[\r\n\t1\r\n]", [], ["2"], "[\r\n\t1,\r\n\t2\r\n]"],
      ["[\n  1,\n  2,\n\n  3\n]", [[0, undefined]], [], "[\n  2,\n\n  3\n]"],
      ["[\n  1,\n  2,\n\n  3\n]", [[1, undefined]], [], "[\n  1,\n  3\n]"],
      ["[\n  1,\n  2,\n\n  3\n]", [[2, undefined]], [], "[\n  1,\n  2\n]"],
      ["[\n  1,\n  2\n]", [[0, undefined], [1, undefined]], [], "[]"],
      ["[\n  1,\n  2\n]", [[0, undefined], [1, undefined]], ["3"], "[\n  3\n]"],
      ["[ {\"a\": [1, 2]} , \"],[\" ]", [[0, "9"]], ["8"], "[ 9 , \"],[\", 8 ]"],
    ] as [string, [number, string | undefined][], string[], string][]) {
      expect(change(text, undefined, changed, ...added), text).toBe(after);
    }

    // The member of an object, wherever the same name is written elsewhere.
    expect(change('{"peers": [{"edges": [1]}], "x": "edges", "edges": [2]}', "edges", [], "3")).toBe('{"peers": [{"edges": [1]}], "x": "edges", "edges": [2,3]}');
    expect(change('{"\\u0065dges": []}', "edges", [], "3")).toBe('{"\\u0065dges": [\n  3\n]}');
    expect(change('{\n  "edges": [\n  ]\n}', "edges", [], "3")).toBe('{\n  "edges": [\n    3\n  ]\n}');
  });

  test("gives the list that was meant, for any list", () => {
    let seed = 1;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const space = () => ["", " ", "\n", "\r\n  ", "\t"][next(5)]!;
    const value = (depth: number): string => {
      const kind = next(depth > 2 ? 3 : 5);
      if (kind === 0) return String(next(100));
      if (kind === 1) return ['"],["', '"a\\"]"', '"edges"', '"{"', "true", "null"][next(6)]!;
      if (kind === 2) return "{}";
      const items = Array.from({ length: next(4) }, (_, i) => `${space()}${kind === 3 ? "" : `"${["edges", "a", "b"][i]}"${space()}:`}${space()}${value(depth + 1)}${space()}`);
      return kind === 3 ? `[${items.join(",")}]` : `{${items.join(",")}}`;
    };
    for (let i = 0; i < 2000; i++) {
      const items = Array.from({ length: next(5) }, () => value(1));
      const list = `[${space()}${items.map((item) => `${space()}${item}${space()}`).join(",")}]`;
      const member = next(2) === 0 ? undefined : "edges";
      const text = member === undefined ? `${space()}${list}${space()}` : `{${space()}"a":${value(1)},"edges"${space()}:${space()}${list},"z":${value(1)}}`;
      const changed = new Map(items.flatMap((_, at): [number, string | undefined][] => (next(3) === 0 ? [[at, next(2) === 0 ? undefined : '{"new":1}']] : [])));
      const added = Array.from({ length: next(3) }, (_, at) => `"added ${at}"`);
      const meant = [...items.flatMap((item, at) => (changed.has(at) ? (changed.get(at) ?? []) : item)), ...added].map((item) => JSON.parse(item) as unknown);
      const after = JSON.parse(editItems(text, member, changed, added)) as { edges: unknown[] };
      expect(member === undefined ? after : after.edges, text).toEqual(meant as never);
      if (member !== undefined) expect({ ...after, edges: [] }, text).toEqual({ ...(JSON.parse(text) as object), edges: [] });
    }
  });
});

describe("a change to a file of a set-up", () => {
  /** A directory with the files that a change needs, and no board. */
  const files = (tokens = "[]\n", policy = '{"edges":[]}\n') => {
    const paths = setupPaths(scratch());
    mkdirSync(paths.boards);
    writeFileSync(paths.tokens, tokens);
    writeFileSync(paths.policy, policy);
    return paths;
  };
  const entry = { agent: "alice", sha256: "a".repeat(64) };

  test("keeps every other entry as it is written", () => {
    const paths = files(`[\n  { "sha256": "${"b".repeat(64)}",\n    "agent": "bob" }\n]\n`, '{\n  "edges": [],\n  "approval": { "deny": ["card.handoff"] }\n}\n');
    changeTokens(readTokens(paths), new Map(), [entry]);
    expect(readFileSync(paths.tokens, "utf8")).toBe(`[\n  { "sha256": "${"b".repeat(64)}",\n    "agent": "bob" },\n  ${JSON.stringify(entry)}\n]\n`);
    const row = { subject: "alice", action: "send:assign", resource: "bob" };
    addEdges(readPolicy(paths), [row]);
    expect(readFileSync(paths.policy, "utf8")).toBe(`{\n  "edges": [\n    ${JSON.stringify(row)}\n  ],\n  "approval": { "deny": ["card.handoff"] }\n}\n`);
    expect(readdirSync(paths.root).sort()).toEqual(["board.json", "boards", "tokens.json"]);
  });

  test("is not made when the file has changed since it was read", () => {
    const paths = files();
    const read = readTokens(paths);
    writeFileSync(paths.tokens, "[ ]\n");
    expect(() => changeTokens(read, new Map(), [entry])).toThrow(`${paths.tokens} changed while this ran`);
    expect(readFileSync(paths.tokens, "utf8")).toBe("[ ]\n");
    expect(readdirSync(paths.root).sort()).toEqual(["board.json", "boards", "tokens.json"]);
  });

  test("is refused when the new text would not load as what was meant", () => {
    const paths = files();
    expect(() => changeTokens(readTokens(paths), new Map(), [entry, entry])).toThrow();
    expect(readFileSync(paths.tokens, "utf8")).toBe("[]\n");
  });

  test.skipIf(process.platform === "win32")("keeps the mode of the file, and a link stays a link", () => {
    const paths = files();
    const real = join(scratch(), "real.json");
    renameSync(paths.tokens, real);
    chmodSync(real, 0o640);
    symlinkSync(real, paths.tokens);
    replaceFile(readTokens(paths), "[ ]\n");
    expect(lstatSync(paths.tokens).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("[ ]\n");
    expect(statSync(real).mode & 0o777).toBe(0o640);
  });

  test("waits for the one before it", async () => {
    const paths = files();
    const order: string[] = [];
    const first = editing(paths, async () => {
      await Bun.sleep(300);
      order.push("first");
    });
    await Bun.sleep(50);
    await Promise.all([first, editing(paths, async () => void order.push("second"))]);
    expect(order).toEqual(["first", "second"]);
    await expect(editing(paths, () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    // A task that failed let go too.
    await editing(paths, async () => {});
    if (process.platform !== "win32") expect(statSync(join(paths.boards, "edit.lock")).mode & 0o777).toBe(0o600);
  });

  test.skipIf(!built)("knows from its lock whether a host has the boards", async () => {
    const paths = files();
    expect(serverState(paths.boards)).toBe("unseen");
    const host = await BoardHost.start({ dir: paths.boards, wasm: readWasm(), policy: () => standalonePolicy({ edges: [] }) });
    expect(serverState(paths.boards)).toBe("open");
    await host.close();
    expect(serverState(paths.boards)).toBe("unseen");
    writeFileSync(join(paths.boards, "host.lock"), "not a database, but as long as this line of text is".repeat(100));
    expect(serverState(paths.boards)).toEqual({ unknown: "SQLITE_NOTADB" });
  });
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

  test("is not served when it was told to stop before it listens, and lets the directory go", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    // Were it to listen first, it would say that this port is taken.
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const start = startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: taken.port!, log: () => {}, signal: AbortSignal.abort() });
    await expect(start).rejects.toMatchObject({ name: "AbortError" });
    await taken.stop(true);
    expect(serverState(join(dir, "boards"))).toBe("unseen");
  });

  test("is not served either when it was told to stop while it opens the boards", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const { config, ...setup } = loadSetup(dir);
    const stop = new AbortController();
    let opening = false;
    // The host asks for the policy when it opens a board, and nothing waits from there to the start of the server.
    const told = {
      ...config,
      get edges() {
        if (!opening) setImmediate(() => stop.abort());
        opening = true;
        return config.edges;
      },
    };
    const start = startServer({ ...setup, config: told, wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {}, signal: stop.signal });
    // Were it to listen, it would have to be stopped for the next test.
    const ended = await start.then((server) => server.stop().then(() => "served"), (e: Error) => e.name);
    expect({ opening, ended }).toEqual({ opening: true, ended: "AbortError" });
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
