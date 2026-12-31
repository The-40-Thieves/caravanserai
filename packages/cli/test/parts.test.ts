// The parts a child process cannot show: every rule for an address, commands
// of two words, changes to a file that keep the rest of it, how a file that
// changes is taken and confirmed, a set-up that fails half way, and a missing
// board core.

import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BoardHost } from "@caravanserai/core/host";
import { hashToken, standalonePolicy, type StaticToken } from "@caravanserai/standalone";
import { publicOrigin } from "../src/address";
import { choose, type Command, parse } from "../src/args";
import { createSetup } from "../src/commands/init";
import { isLoopback } from "../src/commands/serve";
import { agentList, boardList, duration } from "../src/commands/values";
import { addEdges, changeTokens, editing, editItems, replaceFile, serverState } from "../src/edit";
import { type Asked, askServer, outcomeOf, writeInForce } from "../src/in-force";
import { type Watched, type WatchOptions, watchFiles } from "../src/live";
import { COMMANDS } from "../src/main";
import { commandLine } from "../src/output";
import { startServer } from "../src/server";
import { loadSetup, readPolicy, readTokens, type SetupPaths, setupPaths } from "../src/setup";
import { readWasm } from "../src/wasm";
import { becomes, built, cleanUp, scratch, shown } from "./run";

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

test("a time is a whole number of minutes, hours or days, and a list is agent IDs with commas between", () => {
  expect([duration("30m"), duration("12h"), duration("90d")]).toEqual([30 * 60_000, 12 * 3_600_000, 90 * 86_400_000]);
  for (const bad of ["0d", "00h", "1w", "-1h", "", "1", "1.5h", "1H", " 1h", "100000d"]) expect(duration(bad), bad).toBeUndefined();
  expect(agentList("alice")).toEqual(["alice"]);
  expect(agentList("alice,team/bob,alice")).toEqual(["alice", "team/bob"]);
  for (const bad of ["", "a,,b", "a,", "*", "@board", "a b", "a, b"]) expect(agentList(bad), bad).toBeUndefined();
  const [one, two] = ["01JF3Q2Z8X5V7W9Y0A1B2C3D4E", "01JF3Q2Z8X5V7W9Y0A1B2C3D4F"];
  expect(boardList(`${one},${two},${one}`)).toEqual([one, two]);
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

  test("leaves no file behind when the text it was to write is there already", () => {
    const paths = setupPaths(scratch());
    writeFileSync(paths.tokens, "[]");
    const file = readTokens(paths);
    // As after a rename that a network file system made and called a failure, or when another program was as quick.
    writeFileSync(paths.tokens, "[ ]\n");
    replaceFile(file, "[ ]\n");
    expect(readdirSync(paths.root)).toEqual(["tokens.json"]);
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

describe("the looks at files that change", () => {
  /** A file that says "old" and is in force so. `taken` gets each version that is taken, and "bad" is none. */
  function watched(name: string, taken: string[]): Watched {
    const path = join(scratch(), name);
    writeFileSync(path, "old");
    const take = (bytes: Uint8Array) => {
      const text = Buffer.from(bytes).toString();
      taken.push(`${name} ${text}`);
      if (text === "bad") throw new Error(`${path}: no good`);
      return `${path}: took ${text}`;
    };
    return { path, bytes: readFileSync(path), take, kept: "The old one stays" };
  }

  /** Look until `after` has run `count` times, or answers true. It gets the number of each look, from 1, and what it changes the next look sees. What is in force is "not sure" while a read can still change it. A read blocks, so a slow disk holds up the limits as well. */
  async function looks(files: Watched[], count: number, after: (look: number, inForce: string[]) => boolean | void, options: Partial<WatchOptions> = {}): Promise<string[]> {
    const log: string[] = [];
    let look = 0;
    let watch: ReturnType<typeof watchFiles> | undefined;
    await new Promise<void>((done) => {
      const each: WatchOptions["after"] = (inForce) => {
        const over = after(++look, inForce.map((bytes) => (bytes ? Buffer.from(bytes).toString() : "not sure")));
        if (over === true || look === count) done();
      };
      watch = watchFiles({ files, log: (line) => void log.push(line), after: each, every: 10, again: 100, read: async (path) => readFileSync(path), ...options });
    });
    await watch!.stop();
    return log;
  }

  test("take a version that stays once, at the second look that sees it", async () => {
    const taken: string[] = [];
    const file = watched("a", taken);
    const inForce: string[] = [];
    const log = await looks([file], 21, (look, [text]) => {
      inForce.push(text!);
      if (look === 1) writeFileSync(file.path, "new");
    });
    expect(taken).toEqual(["a new"]);
    expect(log).toEqual([`${file.path}: took new`]);
    expect(inForce).toEqual(["old", "old", ...Array<string>(19).fill("new")]);
  });

  test("take nothing that is there for one look only, and say nothing of it", async () => {
    const taken: string[] = [];
    const file = watched("a", taken);
    const log = await looks([file], 12, (look) => {
      if (look === 1) writeFileSync(file.path, "n");
      if (look === 2) writeFileSync(file.path, "new, and still being writ");
      if (look === 3) rmSync(file.path);
      if (look === 4) writeFileSync(file.path, "old");
    });
    expect([taken, log]).toEqual([[], []]);
  });

  test("try a bad version once, say so again and again, and say when the one in force is back", async () => {
    const taken: string[] = [];
    const file = watched("a", taken);
    const log: string[] = [];
    let back = 0;
    await looks([file], Infinity, (look, [text]) => {
      expect(text).toBe("old");
      if (look === 1) writeFileSync(file.path, "bad");
      if (back === 0 && log.length === 3) {
        back = look;
        writeFileSync(file.path, "old");
      }
      return back > 0 && look === back + 5;
    }, { log: (line) => void log.push(line) });
    expect(taken).toEqual(["a bad"]);
    expect(log.pop()).toBe(`${file.path}: this is the version in force again`);
    expect(log).toHaveLength(3);
    expect(new Set(log)).toEqual(new Set([`${file.path}: no good. The old one stays`]));
  });

  test("keep what is in force when the file is removed, and say that it is missing", async () => {
    const taken: string[] = [];
    const file = watched("a", taken);
    const log = await looks([file], 5, (look, [text]) => {
      expect(text).toBe("old");
      if (look === 1) rmSync(file.path);
    }, { again: 60_000 });
    expect(log).toEqual([`${file.path} is missing. The old one stays`]);
    expect(taken).toEqual([]);
  });

  test("take two files in their order in one look, also when the first is bad", async () => {
    const taken: string[] = [];
    const files = [watched("a", taken), watched("b", taken)];
    const inForce: string[][] = [];
    await looks(files, 4, (look, texts) => {
      inForce.push(texts);
      if (look === 1) for (const [i, text] of ["bad", "new"].entries()) writeFileSync(files[i]!.path, text);
    });
    expect(taken).toEqual(["a bad", "b new"]);
    expect(inForce).toEqual([["old", "old"], ["old", "old"], ["old", "new"], ["old", "new"]]);
  });

  test("take nothing once they are stopped, not even in a look that is under way", async () => {
    const taken: string[] = [];
    const file = watched("a", taken);
    await looks([file], 3, () => {});
    writeFileSync(file.path, "new");
    await Bun.sleep(100);
    expect(taken).toEqual([]);

    // The third look asks for the path when it starts to read, and has seen the new version once.
    writeFileSync(file.path, "old");
    let asked = 0;
    let after = 0;
    let ended: Promise<void> | undefined;
    const { path } = file;
    const watch = watchFiles({
      files: [Object.defineProperty({ ...file }, "path", {
        get() {
          if (++asked === 3) ended = watch.stop();
          return path;
        },
      })],
      log: () => {},
      after: () => void (++after === 1 && writeFileSync(path, "new")),
      every: 10,
    });
    await becomes("the third look has begun", () => ended !== undefined);
    await ended;
    expect({ asked, after, taken }).toEqual({ asked: 3, after: 2, taken: [] });
  });

  /** Reads each file at once, but for the paths in `hung`: a read of one ends only when `end` is called, with what the file has then. `under` says how many are under way. */
  function slowReads() {
    const hung = new Set<string>();
    const reads: Array<{ path: string; end: () => void }> = [];
    return {
      hung,
      async read(path: string): Promise<Uint8Array> {
        if (!hung.has(path)) return readFileSync(path);
        return new Promise((done) => reads.push({ path, end: () => done(readFileSync(path)) }));
      },
      under: (path: string) => reads.filter((read) => read.path === path).length,
      end(path: string) {
        for (const { end } of reads.splice(0).filter((read) => read.path === path)) end();
      },
    };
  }

  test("take the first file as soon as ever while the read of another one never ends, and say so of that one", async () => {
    for (const held of ["b", "c"]) {
      const taken: string[] = [];
      const files = [watched("a", taken), watched("b", taken), watched("c", taken)];
      const [a, b, c] = files;
      const { path } = held === "b" ? b! : c!;
      const slow = slowReads();
      slow.hung.add(path);
      const inForce: string[][] = [];
      const late = `${path} cannot be read within 3 seconds. The old one stays`;
      const log: string[] = [];
      // The limit is far off for the first looks, so what they take waits for no limit.
      await looks(files, Infinity, (look, texts) => {
        inForce.push(texts);
        if (look === 1) for (const file of files) writeFileSync(file.path, "new");
        return log.filter((line) => line === late).length > 1;
      }, { read: slow.read, limit: 3_000, log: (line) => void log.push(line) });
      expect(inForce.slice(0, 3).map(([text]) => text)).toEqual(["old", "old", "new"]);
      // Nothing that is read waits for the last file. Beside a second read that hangs, a machine with one or two processors could not read the first file, so none is begun after one.
      expect(taken).toEqual(held === "b" ? ["a new"] : ["a new", "b new"]);
      expect(slow.under(path)).toBe(1);
      expect(new Set(log)).toEqual(new Set([`${a!.path}: took new`, ...(held === "b" ? [] : [`${b!.path}: took new`]), late]));
    }
  });

  test("take the others when the read of the first never ends, but only after its limit", async () => {
    const taken: string[] = [];
    const files = [watched("a", taken), watched("b", taken)];
    const slow = slowReads();
    slow.hung.add(files[0]!.path);
    for (const { path } of files) writeFileSync(path, "new");
    const began = performance.now();
    let first: number | undefined;
    const log = await looks(files, Infinity, (_, [, b]) => {
      first ??= performance.now() - began;
      return b === "new";
    }, { read: slow.read, limit: 200, again: 60_000 });
    expect(first).toBeGreaterThan(190);
    expect(taken).toEqual(["b new"]);
    expect(log).toEqual([`${files[0]!.path} cannot be read within 0.2 seconds. The old one stays`, `${files[1]!.path}: took new`]);
    expect(slow.under(files[0]!.path)).toBe(1);
  });

  test("begin no second read beside one that hangs, and take nothing that a late one gives", async () => {
    const taken: string[] = [];
    const file = watched("a", taken);
    const slow = slowReads();
    slow.hung.add(file.path);
    let ended: number | undefined;
    const log = await looks([file], Infinity, (look, [text]) => {
      if (ended !== undefined) return text === "new";
      expect(slow.under(file.path)).toBe(1);
      if (look < 10) return;
      ended = look;
      // The late read has this text, and the next ones have another.
      writeFileSync(file.path, "late");
      slow.end(file.path);
      slow.hung.clear();
      writeFileSync(file.path, "new");
    }, { read: slow.read, limit: 50, again: 60_000 });
    expect(taken).toEqual(["a new"]);
    expect(log).toEqual([`${file.path} cannot be read within 0.05 seconds. The old one stays`, `${file.path}: took new`]);
  });

  test("say that a read was over its limit also when it ended before a look, or right after the only one that saw it", async () => {
    // A look waits half a second for the second file. With the first limit the read is over it, and ends, between two looks.
    for (const [limit, ends] of [[700, 850], [400, 700]] as const) {
      const files = [watched("a", []), watched("b", [])];
      const { path } = files[1]!;
      let reads = 0;
      const read = async (from: string) => {
        if (from === path && ++reads === 1) await Bun.sleep(ends);
        return readFileSync(from);
      };
      const log = await looks(files, 5, () => {}, { read, limit, every: 1_000, again: 60_000 });
      expect(log).toEqual([`${path} cannot be read within ${limit / 1_000} seconds. The old one stays`, `${path}: this is the version in force again`]);
    }
  });

  test("stop at once, whichever file has a read that hangs, and take nothing from it later", async () => {
    for (const held of [0, 1]) {
      const taken: string[] = [];
      const files = [watched("a", taken), watched("b", taken)];
      const { path } = files[held]!;
      const slow = slowReads();
      slow.hung.add(path);
      let after = 0;
      const watch = watchFiles({ files, log: () => {}, after: () => void after++, every: 10, read: slow.read });
      await becomes("the read has begun", () => slow.under(path) === 1);
      // Whatever holds up this process holds up both.
      expect(await Promise.race([watch.stop().then(() => "stopped"), Bun.sleep(250).then(() => "late")])).toBe("stopped");
      const looked = after;
      for (const file of files) writeFileSync(file.path, "new");
      slow.end(path);
      await Bun.sleep(100);
      expect({ after, taken }).toEqual({ after: looked, taken: [] });
    }
  });

  test("do not say that a version stays in force while a read from before can still end with another one", async () => {
    const taken: string[] = [];
    const files = [watched("a", taken), watched("b", taken)];
    const { path } = files[1]!;
    const said: string[] = [];
    let held: (() => void) | undefined;
    let hold = false;
    const read = async (from: string) => {
      const bytes = readFileSync(from);
      if (from !== path || !hold) return bytes;
      hold = false;
      await new Promise<void>((done) => (held = done));
      return bytes;
    };
    await looks(files, Infinity, (look, [, b]) => {
      said.push(b!);
      if (look === 1) writeFileSync(path, "new");
      // The next read finds the new version for the second time, and ends only after the file is as it was.
      if (look === 2) hold = true;
      if (look === 3) {
        writeFileSync(path, "old");
        held!();
      }
      return look > 3 && b === "old";
    }, { read });
    expect(taken).toEqual(["b new", "b old"]);
    expect(said.slice(0, 4)).toEqual(["old", "old", "not sure", "new"]);
  });

  test("say what is in force beside a read that is over its limit: nothing of it is taken any more", async () => {
    const files = [watched("a", []), watched("b", [])];
    const slow = slowReads();
    slow.hung.add(files[1]!.path);
    const said: string[] = [];
    await looks(files, Infinity, (_, [, b]) => {
      said.push(b!);
      return b === "old";
    }, { read: slow.read, limit: 3_000 });
    expect(new Set(said)).toEqual(new Set(["not sure", "old"]));
    expect(slow.under(files[1]!.path)).toBe(1);
  });

  test("let the time between two looks pass between two reads of a file, also when they are slow", async () => {
    const files = [watched("a", []), watched("b", [])];
    const gaps: number[] = [];
    let ended: number | undefined;
    const read = async (from: string) => {
      if (from !== files[1]!.path) return readFileSync(from);
      if (ended !== undefined) gaps.push(performance.now() - ended);
      const bytes = readFileSync(from);
      await Bun.sleep(180);
      ended = performance.now();
      return bytes;
    };
    await looks(files, 5, () => {}, { read, every: 200 });
    expect(gaps.length).toBeGreaterThan(2);
    // A timer can end a little early.
    expect(Math.min(...gaps)).toBeGreaterThan(190);
  });

  test("leave no timer behind that keeps the program from ending", async () => {
    const live = pathToFileURL(join(import.meta.dir, "../src/live.ts")).href;
    const script = `
      import { watchFiles } from ${JSON.stringify(live)};
      const file = { path: "a", bytes: new Uint8Array(), take: () => "", kept: "" };
      const watch = watchFiles({ files: [file, file], log: () => {}, read: () => new Promise(() => {}), limit: 60_000 });
      await Bun.sleep(20);
      await watch.stop();`;
    const program = Bun.spawn([process.execPath, "-e", script], { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 30_000 });
    expect({ code: await program.exited, err: await new Response(program.stderr).text() }).toEqual({ code: 0, err: "" });
  });

  test.skipIf(process.platform === "win32")("take the first file while another one is a pipe that nobody writes to", async () => {
    const taken: string[] = [];
    const files = [watched("a", taken), watched("b", taken), watched("c", taken)];
    const pipes = files.slice(1).map(({ path }) => path);
    for (const path of pipes) {
      rmSync(path);
      expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    }
    writeFileSync(files[0]!.path, "new");
    try {
      const log = await looks(files, Infinity, (_, [text]) => text === "new", { read: readFile, limit: 60_000 });
      expect(log).toEqual([`${files[0]!.path}: took new`]);
    } finally {
      // The read of the second file is still there, and ends when a writer comes and goes. There is none of the third.
      closeSync(openSync(pipes[0]!, constants.O_WRONLY | constants.O_NONBLOCK));
      expect(() => openSync(pipes[1]!, constants.O_WRONLY | constants.O_NONBLOCK)).toThrow("ENXIO");
    }
  });
});

describe("what a server has in force", () => {
  const TOKENS = '[{"agent":"alice","sha256":"a"}]'.replace('"a"}', `"${"a".repeat(64)}"}`);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const bytes = (text: string) => new TextEncoder().encode(text);
  const POLICY = '{"edges":[]}';
  const setup = (tokens = "[]"): SetupPaths => {
    const paths = setupPaths(scratch());
    mkdirSync(paths.boards, { mode: 0o700 });
    writeFileSync(paths.tokens, tokens);
    writeFileSync(paths.policy, POLICY);
    return paths;
  };
  const inForce = (paths: SetupPaths) => join(paths.boards, "in-force.json");
  const say = (paths: SetupPaths, tokens: string) => writeInForce(paths.boards, bytes(tokens), bytes(POLICY));
  const isEmpty = (list: readonly StaticToken[]) => list.length === 0;
  /** Do something while a host has the boards that never writes the file, as one of an older build. */
  async function withHost(paths: SetupPaths, task: () => Promise<void>) {
    const host = await BoardHost.start({ dir: paths.boards, wasm: readWasm(), policy: () => standalonePolicy({ edges: [] }) });
    try {
      await task();
    } finally {
      await host.close();
    }
  }

  test.skipIf(!built)("confirms the token list alone while it does not name the policy", async () => {
    const paths = setup();
    await withHost(paths, async () => {
      for (const [rows, outcome] of [[undefined, "confirmed"], [() => true, { unconfirmed: expect.stringContaining("has not confirmed this within 10 seconds") }]] as const) {
        const asked = askServer(paths);
        writeInForce(paths.boards, bytes("[]"), undefined);
        expect(await outcomeOf(paths, asked, isEmpty, rows)).toEqual(outcome);
      }
    });
  });

  test("is written as two digests, over one that is there, for its owner only whatever the umask", () => {
    const paths = setup();
    // As a server leaves it that is killed in the middle.
    writeFileSync(`${inForce(paths)}.new`, "half");
    const umask = process.umask();
    try {
      for (const mask of [0o000, 0o777]) {
        process.umask(mask);
        say(paths, TOKENS);
        expect(JSON.parse(readFileSync(inForce(paths), "utf8"))).toEqual({ v: 1, tokens: hash(TOKENS), policy: hash(POLICY) });
        if (process.platform !== "win32") expect(statSync(inForce(paths)).mode & 0o777).toBe(0o600);
      }
    } finally {
      process.umask(umask);
    }
    expect(readdirSync(paths.boards)).toEqual(["in-force.json"]);
  });

  test("is not taken from a file that a killed server left, although that names the very text of the list", async () => {
    // An agent was added and revoked again, so the text is the old one.
    const paths = setup("[]");
    say(paths, "[]");
    const began = performance.now();
    expect(await outcomeOf(paths, askServer(paths), isEmpty)).toBe("unseen");
    expect(performance.now() - began).toBeGreaterThan(2_900);
    expect(existsSync(inForce(paths))).toBe(false);
  });

  test("is not asked where no server was seen and none has left word, whoever can write there", async () => {
    const paths = setup();
    if (process.platform !== "win32") chmodSync(paths.boards, 0o770);
    const asked = askServer(paths);
    expect(asked).toEqual({ seen: "unseen", left: false });
    // Whatever holds up this process holds up both.
    expect(await Promise.race([outcomeOf(paths, asked, isEmpty), Bun.sleep(1_000).then(() => "late")])).toBe("unseen");
  });

  test("cannot be asked for when the file cannot be removed", async () => {
    const paths = setup();
    mkdirSync(inForce(paths));
    const outcome = await outcomeOf(paths, askServer(paths), isEmpty);
    expect(outcome).toEqual({ unconfirmed: expect.stringMatching(/in-force\.json cannot be removed \(E[A-Z]+\), so no server can be asked$/) });
  });

  test.skipIf(process.platform !== "win32")("is asked for also when a program that reads the file keeps it for a moment, which Windows then does not remove", async () => {
    const hold = "$file = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Threading.Thread]::Sleep(60000)";
    for (let tries = 1; ; tries++) {
      const paths = setup();
      say(paths, "[]");
      const program = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", hold], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, HELD: inForce(paths) } });
      // The command sleeps only once Windows has refused, so the program keeps the file until then, however late this process goes on.
      const sleep = Bun.sleepSync;
      const refused = spyOn(Bun, "sleepSync").mockImplementation((ms) => {
        program.kill();
        sleep(ms);
      });
      try {
        expect(new TextDecoder().decode((await program.stdout.getReader().read()).value)).toStartWith("held");
        const asked = askServer(paths);
        // On a busy machine the program can take longer to end than the command tries, or this process stands still until that time is over.
        if (asked.failed !== undefined && tries < 3) continue;
        expect(asked).toEqual({ seen: "unseen", left: true });
        expect(refused).toHaveBeenCalled();
        expect(existsSync(inForce(paths))).toBe(false);
        return;
      } finally {
        refused.mockRestore();
        program.kill();
        await program.exited;
      }
    }
  });

  test("is still read once when the command itself stood still for longer than it waits", async () => {
    const paths = setup("[]");
    say(paths, TOKENS);
    const asked = askServer(paths);
    const outcome = outcomeOf(paths, asked, isEmpty);
    await Bun.sleep(150);
    say(paths, "[]");
    // As with Ctrl-Z, or when the machine sleeps.
    Bun.sleepSync(11_200);
    expect(await outcome).toBe("confirmed");
  });

  test("is still read once when the command stood still in the middle of a look, or shortly before the end of the wait", async () => {
    for (const [first, still] of [[0, 3_600], [2_300, 900]] as const) {
      const paths = setup("[]");
      say(paths, TOKENS);
      const outcome = outcomeOf(paths, askServer(paths), isEmpty);
      if (first > 0) await Bun.sleep(first);
      // A look that has begun finds no file, and hears of that only after the command went on.
      Bun.sleepSync(100);
      say(paths, "[]");
      Bun.sleepSync(still);
      expect(await outcome).toBe("confirmed");
    }
  });

  test("says so when a server that is not seen puts the file back, and has not taken the change", async () => {
    const paths = setup("[]");
    say(paths, TOKENS);
    const asked = askServer(paths);
    expect(asked).toEqual({ seen: "unseen", left: true });
    say(paths, TOKENS);
    expect(await outcomeOf(paths, asked, isEmpty)).toEqual({ unconfirmed: `a server is running on ${paths.root}, and has not taken this within 10 seconds` });
  });

  test("says so when the list has the entry again that a command removed", async () => {
    const paths = setup("[]");
    say(paths, TOKENS);
    const asked = askServer(paths);
    // An editor saves its old copy, and a server takes that.
    writeFileSync(paths.tokens, TOKENS);
    say(paths, TOKENS);
    const began = performance.now();
    expect(await outcomeOf(paths, asked, isEmpty)).toEqual({ undone: paths.tokens });
    // Well before the end of the wait, which is 10 seconds.
    expect(performance.now() - began).toBeLessThan(8_000);
  });

  test("covers the policy only for a command that changed it", async () => {
    const paths = setup("[]");
    say(paths, "[]");
    const asked = askServer(paths);
    say(paths, "[]");
    writeFileSync(paths.policy, '{"edges":[] }');
    expect(await outcomeOf(paths, asked, isEmpty)).toBe("confirmed");
    expect(await outcomeOf(paths, asked, isEmpty, () => true)).toHaveProperty("unconfirmed");
  });

  test("says so when the policy in force has not the rows that a command added, whatever else changed in it", async () => {
    const paths = setup("[]");
    const row = '{"subject":"alice","action":"send:card.claim","resource":"@board"}';
    const other = row.replace("alice", "bob");
    for (const [policy, outcome] of [[`{"edges":[${other},${row}]}`, "confirmed"], [`{"edges":[${other}]}`, { undone: paths.policy }]] as const) {
      say(paths, "[]");
      const asked = askServer(paths);
      writeFileSync(paths.policy, policy);
      writeInForce(paths.boards, bytes("[]"), bytes(policy));
      expect(await outcomeOf(paths, asked, isEmpty, (edges) => edges.some(({ subject }) => subject === "alice"))).toEqual(outcome);
    }
  });

  test.skipIf(process.platform === "win32")("is waited for no longer than ever while a file cannot be read, and board.json is not read when it says nothing of it", async () => {
    const unread = (paths: SetupPaths) => ({ unconfirmed: `the files in ${paths.root} cannot be read within 10 seconds, so nobody can tell what a server has taken` });
    const hold = async (held: "tokens" | "policy", task: (paths: SetupPaths, asked: Asked) => Promise<void>, isRead = true) => {
      const paths = setup("[]");
      say(paths, "[]");
      const asked = askServer(paths);
      const pipe = paths[held];
      rmSync(pipe);
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
      try {
        const began = performance.now();
        await task(paths, asked);
        // Less than a wait of 10 seconds that begins again when the server comes back.
        expect(performance.now() - began).toBeLessThan(11_900);
      } finally {
        // Lets the read end, and fails when there is none.
        const end = () => closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
        if (isRead) end();
        else expect(end).toThrow("ENXIO");
      }
    };
    // Two at a time: each read that hangs keeps a thread, and a machine with few processors has few of them.
    await Promise.all([
      hold("tokens", async (paths, asked) => {
        writeInForce(paths.boards, bytes("[]"), undefined);
        expect(await outcomeOf(paths, asked, isEmpty, () => true)).toEqual(unread(paths));
      }),
      // A server that comes back shortly before the command gives up on it.
      hold("tokens", async (paths, asked) => {
        const back = Bun.sleep(2_400).then(() => say(paths, "[]"));
        expect(await outcomeOf(paths, asked, isEmpty)).toEqual(unread(paths));
        await back;
      }),
    ]);
    await Promise.all([
      hold("policy", async (paths, asked) => {
        say(paths, "[]");
        expect(await outcomeOf(paths, asked, isEmpty, () => true)).toEqual(unread(paths));
      }),
      // While the read of board.json hangs, the server leaves its digest out.
      hold("policy", async (paths, asked) => {
        writeInForce(paths.boards, bytes("[]"), undefined);
        expect(await outcomeOf(paths, asked, isEmpty, () => true)).toEqual({ unconfirmed: `a server is running on ${paths.root}, and has not taken this within 10 seconds` });
      }, false),
    ]);
    // A machine that stands still for a moment makes the wait longer.
  }, { timeout: 90_000, retry: 2 });

  test.skipIf(process.platform === "win32")("is not taken for missing when its file is there and cannot be read, also shortly before the end of the wait", async () => {
    await Promise.all(
      ([[0, 3_900], [2_700, 4_900]] as const).map(async ([after, most]) => {
        const paths = setup("[]");
        say(paths, "[]");
        const asked = askServer(paths);
        expect(asked).toEqual({ seen: "unseen", left: true });
        const began = performance.now();
        const appears = Bun.sleep(after).then(() => expect(Bun.spawnSync(["mkfifo", inForce(paths)]).exitCode).toBe(0));
        if (after === 0) await appears;
        try {
          expect(await outcomeOf(paths, asked, isEmpty)).toEqual({ unconfirmed: `the files in ${paths.root} cannot be read within 3 seconds, so nobody can tell what a server has taken` });
          expect(performance.now() - began).toBeLessThan(most);
        } finally {
          await appears;
          closeSync(openSync(inForce(paths), constants.O_WRONLY | constants.O_NONBLOCK));
        }
      }),
    );
  }, { timeout: 30_000, retry: 2 });

  test.skipIf(!built)("is not known of a host that does not write the file", async () => {
    const paths = setup("[]");
    await withHost(paths, async () => {
      const asked = askServer(paths);
      expect(asked).toEqual({ seen: "open", left: false });
      expect(await outcomeOf(paths, asked, isEmpty)).toEqual({ unconfirmed: `a server has ${paths.root} open, and has not confirmed this within 10 seconds` });
    });
  });

  test("is not known when the lock of the host cannot be read", async () => {
    const paths = setup("[]");
    writeFileSync(join(paths.boards, "host.lock"), "not a database, and long enough to be looked at as one".repeat(100));
    const outcome = await outcomeOf(paths, askServer(paths), isEmpty);
    expect(outcome).toEqual({ unconfirmed: `nobody can tell whether a server is running on ${paths.root} (SQLITE_NOTADB), and none has confirmed this within 10 seconds` });
  });

  test.skipIf(!built)("confirms a change only once it names the new list", async () => {
    const paths = setup("[]");
    await withHost(paths, async () => {
      const asked = askServer(paths);
      // The end of a look that began before the change, and then of one that saw it.
      say(paths, TOKENS);
      const began = performance.now();
      const taken = Bun.sleep(1_000).then(() =>
        becomes("the server says so", () => {
          try {
            say(paths, "[]");
            return true;
          } catch {
            // Windows, while the command reads the file. A server tries again too.
            return false;
          }
        }),
      );
      expect(await outcomeOf(paths, asked, isEmpty)).toBe("confirmed");
      expect(performance.now() - began).toBeGreaterThan(950);
      await taken;
    });
  });

  test.skipIf(!built || process.platform === "win32")("is not believed from a file or a directory that others can write", async () => {
    const paths = setup("[]");
    await withHost(paths, async () => {
      const asked = askServer(paths);
      const real = join(scratch(), "real.json");
      say(paths, "[]");
      renameSync(inForce(paths), real);
      symlinkSync(real, inForce(paths));
      expect(await outcomeOf(paths, asked, isEmpty)).toHaveProperty("unconfirmed");

      rmSync(inForce(paths));
      say(paths, "[]");
      chmodSync(inForce(paths), 0o620);
      expect(await outcomeOf(paths, asked, isEmpty)).toHaveProperty("unconfirmed");

      chmodSync(inForce(paths), 0o600);
      chmodSync(paths.boards, 0o770);
      expect(await outcomeOf(paths, asked, isEmpty)).toEqual({ unconfirmed: `other users can write in ${paths.boards}, so nothing there proves what a server does` });
      chmodSync(paths.boards, 0o700);
      expect(await outcomeOf(paths, asked, isEmpty)).toBe("confirmed");
    });
  });
});

describe.skipIf(!built)("a set-up", () => {
  /** Start the server of the set-up in `dir`. `reached` waits until it has the head of a request that it has not answered. */
  async function started(dir: string) {
    const listens = spyOn(Bun, "serve");
    try {
      const server = await startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {} });
      const { value } = listens.mock.results[0]!;
      return { ...server, reached: () => becomes("the server has the request", () => (value as Bun.Server<unknown>).pendingRequests === 1) };
    } finally {
      listens.mockRestore();
    }
  }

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
      // What it has in force is there for as long as it runs.
      const inForce = join(dir, "boards", "in-force.json");
      await becomes("the server says what it has in force", () => existsSync(inForce));
      await server.stop();
      expect(readdirSync(join(dir, "boards")).filter((f) => f.startsWith("in-force.json"))).toEqual([]);
      await expect(fetch(home)).rejects.toThrow();
      expect(readdirSync(join(dir, "boards")).filter((f) => f.endsWith("-journal"))).toEqual([]);
    }
  });

  test("is served also when the server cannot say what it has in force, and the log has that once", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const inForce = join(dir, "boards", "in-force.json");
    mkdirSync(inForce);
    const log: string[] = [];
    const server = await startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: (line) => void log.push(line) });
    await becomes("the log has it", () => log.length > 0);
    await Bun.sleep(1_500);
    expect(log).toEqual([expect.stringMatching(/in-force\.json cannot be written \(E[A-Z]+\), so the commands cannot tell what is in force$/)]);
    expect((await fetch(`${server.origin}/boards/${server.boards[0]}/home`)).status).toBe(200);
    await server.stop();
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
    // The policy is read before the host opens the boards, and the order to stop is heard only right before the server listens.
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
    const server = await started(dir);
    const socket = connect(Number(new URL(server.origin).port), "127.0.0.1");
    let answer = "";
    socket.on("data", (bytes) => (answer += bytes));
    const over = new Promise((done) => socket.on("close", done));
    socket.on("error", () => {});
    socket.write(`POST /boards/${server.boards[0]}/mcp HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{`);
    await server.reached();
    const stopped = server.stop();
    await Bun.sleep(300);
    socket.write("}");
    await Promise.all([over, stopped]);
    expect(answer).toStartWith("HTTP/1.1 401");
  });

  test("is served to the last write: one that is still coming in when the server stops is made, with a wake stream open", async () => {
    const lastWrite = async () => {
      const dir = scratch();
      await createSetup(dir, "https://a.example", readWasm());
      const token = "made-up-token-of-alice";
      writeFileSync(join(dir, "tokens.json"), JSON.stringify([{ agent: "alice", sha256: await hashToken(token) }]));
      const server = await started(dir);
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
      await server.reached();
      const start = Date.now();
      const stopped = server.stop();
      await Bun.sleep(300);
      socket.write(body.slice(20));
      await over;
      const ms = Date.now() - start;
      await stopped;
      return { answer, ms };
    };
    let last = await lastWrite();
    // The server waits 2 seconds for it. A machine that stood still that long proves nothing.
    if (last.ms >= 2_000) last = await lastWrite();
    expect(last.answer).toStartWith("HTTP/1.1 200");
    expect(last.answer).toContain('"seq":1');
  });

  test("holds an `inbox` call that waits until a delivery, and answers it at once when the server stops", async () => {
    const dir = scratch();
    await createSetup(dir, "https://a.example", readWasm());
    const [alice, bob] = ["made-up-token-of-alice", "made-up-token-of-bob"];
    writeFileSync(join(dir, "tokens.json"), JSON.stringify([{ agent: "alice", sha256: await hashToken(alice) }, { agent: "bob", sha256: await hashToken(bob) }]));
    const listens = spyOn(Bun, "serve");
    const asks = spyOn(BoardHost.prototype, "inbox");
    const closes = spyOn(BoardHost.prototype, "close");
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      server = await startServer({ ...loadSetup(dir), wasm: readWasm(), hostname: "127.0.0.1", port: 0, log: () => {} });
      const limits = spyOn(listens.mock.results[0]!.value as Bun.Server<unknown>, "timeout");
      const { origin, boards } = server;
      const board = boards[0]!;
      const post = (token: string, name: string, args: object) =>
        fetch(`${origin}/boards/${board}/mcp`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
      const call = async (token: string, name: string, args: object) => {
        const response = await post(token, name, args);
        return { status: response.status, page: ((await response.json()) as { result: { structuredContent: { items: object[] } } }).result.structuredContent };
      };
      // The host has each call before the test goes on, however slow the machine is.
      const waiting = async (calls: number, held: Promise<unknown>) => {
        let early: { answer: unknown } | undefined;
        held.then((answer) => (early = { answer }), (error: unknown) => (early = { answer: error }));
        for (const end = Date.now() + 30_000; asks.mock.calls.length < calls && !early && Date.now() < end; ) await Bun.sleep(5);
        await Bun.sleep(200);
        expect(early).toBeUndefined();
        expect(asks).toHaveBeenCalledTimes(calls);
      };

      // Bun's own limit on a request in which nothing is sent is shorter than
      // a wait may be. It stays for whoever has no good token.
      expect((await post("made-up-token-of-nobody", "inbox", { board, wait_ms: 50_000 })).status).toBe(401);
      expect(limits).not.toHaveBeenCalled();
      const first = call(bob, "inbox", { board, wait_ms: 50_000 });
      await waiting(1, first);
      expect(limits.mock.calls.map(([, seconds]) => seconds)).toEqual([75]);
      const envelope = { v: 1, board, message_id: "m1", recipient: "bob", kind: "assign", payload: { task: "Count the pages." } };
      await call(alice, "send", { envelope });
      expect((await first).page.items).toHaveLength(1);
      // Both requests are over, so neither connection keeps the longer limit.
      expect([...new Map(limits.mock.calls).values()]).toEqual([10, 10]);

      const second = call(bob, "inbox", { board, wait_ms: 50_000, seen: 1 });
      await waiting(2, second);
      // The host closes when no request runs any more, or after two seconds. That ends a call too, but not at once.
      const closed = (asks.mock.results[1]!.value as Promise<unknown>).then(() => closes.mock.calls.length);
      const stopped = server.stop();
      expect(await closed).toBe(0);
      expect(await second).toMatchObject({ status: 200, page: { items: [{ envelope: { message_id: "m1" } }] } });
      await stopped;
    } finally {
      asks.mockRestore();
      closes.mockRestore();
      listens.mockRestore();
      await server?.stop();
    }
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
    const server = await started(dir);
    const socket = connect(Number(new URL(server.origin).port), "127.0.0.1");
    const over = new Promise((done) => socket.on("close", done));
    socket.on("error", () => {});
    socket.write(`POST /boards/${server.boards[0]}/mcp HTTP/1.1\r\nHost: a\r\nContent-Length: 2\r\n\r\n{`);
    await server.reached();
    const asked = performance.now();
    await server.stop();
    await over;
    // 2 seconds for the request and 2 for the last answers, and room for a slow machine.
    expect(performance.now() - asked).toBeLessThan(15_000);
    await expect(fetch(`${server.origin}/boards/${server.boards[0]}/home`)).rejects.toThrow();
  });
});
