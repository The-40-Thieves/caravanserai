// The command as a user runs it: a child process, a real directory and a
// real port. Needs the release wasm build.

import { BoardHost } from "@caravanserai/core/host";
import { MAX_BODY_BYTES } from "@caravanserai/core/mcp";
import { wasmUrl } from "@caravanserai/core/wasm";
import { hashToken, standalonePolicy } from "@caravanserai/standalone";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { CLIENTS, setVariable, STDIO } from "../src/clients";
import { STARTER_POLICY } from "../src/commands/init";
import { editing } from "../src/edit";
import { writeInForce } from "../src/in-force";
import { COMMANDS } from "../src/main";
import { PROGRAM, quote } from "../src/output";
import { signRecords } from "../src/server";
import { setupPaths } from "../src/setup";
import { NODE } from "./node";
import { becomes, built, cleanUp, home, type Result, run, scratch, serve, shown } from "./run";

// Each test starts the command several times, which takes seconds on a busy machine.
setDefaultTimeout(240_000);
afterEach(cleanUp);

const URL_GIVEN = "https://boards.example.com";
const TICKET = /^caravanserai:1\/([0-9A-HJKMNP-TV-Z]{26})\?key=(ed25519%3A[A-Za-z0-9_-]{43})&home=(\S+)\n$/;
const ALICE = "made-up-token-of-alice";

/** The parts of the one ticket in `out`. */
function ticket(out: string): { board: string; key: string; home: string } {
  const m = TICKET.exec(out);
  if (!m) throw new Error(`not one ticket: ${JSON.stringify(out)}`);
  return { board: m[1]!, key: decodeURIComponent(m[2]!), home: decodeURIComponent(m[3]!) };
}

const boardIn = (dir: string) => readdirSync(join(dir, "boards")).find((f) => f.endsWith(".key"))!.slice(0, 26);
const listTokens = async (dir: string) => writeFileSync(join(dir, "tokens.json"), JSON.stringify([{ agent: "alice", sha256: await hashToken(ALICE) }]));

/** Do something with the boards of a setup, as a program with a host of its own. */
async function withHost(dir: string, task: (host: BoardHost) => Promise<unknown>, locator?: (board: string) => string) {
  const host = await BoardHost.start({ dir: join(dir, "boards"), wasm: readFileSync(wasmUrl), policy: () => standalonePolicy(STARTER_POLICY), warn: () => {}, ...(locator && { locator }) });
  try {
    await task(host);
  } finally {
    await host.close();
  }
}

/** Sign every board of a directory for the address in its server.json, as serve does when it starts. */
const signBoards = (dir: string) => withHost(dir, (host) => signRecords(host, URL_GIVEN), (board) => `${URL_GIVEN}/boards/${board}`);

/** Open the wake stream of `agent`, and wait for its first message. `code` is what it was closed with. */
async function wakeStream(origin: string, board: string, agent: string, token: string): Promise<{ code(): number | undefined; close(): void }> {
  const socket = new WebSocket(`${origin.replace("http", "ws")}/boards/${board}/partyline/wake/${agent}?v=1&token=${token}`);
  let code: number | undefined;
  await new Promise((open, failed) => {
    socket.onmessage = open;
    socket.onclose = (e) => {
      code = e.code;
      failed(new Error(`closed with ${e.code}`));
    };
  });
  return { code: () => code, close: () => socket.close() };
}

/** Every file in the boards directory of a setup, with what is in it. */
const filesIn = (dir: string) => Object.fromEntries(readdirSync(join(dir, "boards")).map((name) => [name, readFileSync(join(dir, "boards", name)).toString("base64")]));

/** Expect a failure told in `lines` lines, each of them the command's own, with no stack trace. */
function expectLines(refused: Result, lines: number) {
  expect(refused.code).toBe(1);
  const said = refused.err.trimEnd().split("\n");
  expect(said, refused.err).toHaveLength(lines);
  for (const line of said) expect(line).toStartWith("caravanserai: ");
}

/** Run a command line as the user's shell does. */
async function inShell(line: string): Promise<{ out: string; err: string }> {
  const shell = process.platform === "win32" ? ["powershell", "-NoProfile", "-NonInteractive", "-Command"] : ["sh", "-c"];
  const child = Bun.spawn([...shell, line], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: home(), USERPROFILE: home() } });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { out: out.replaceAll("\r", ""), err };
}

/** Call one tool of a board as the holder of `token`. */
async function call(origin: string, board: string, token: string, name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/boards/${board}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

const message = (board: string, id: string) => ({
  envelope: { v: 1, board, message_id: id, recipient: "bob", kind: "assign", payload: { task: "Count the pages." } },
});

describe.skipIf(!built)("init", () => {
  test("with an address, makes a setup that is ready to serve and prints only the ticket", async () => {
    const dir = join(scratch(), "a", "team board");
    const made = await run(["init", dir, "--url", URL_GIVEN]);
    expect(made).toMatchObject({ code: 0 });
    const t = ticket(made.out);
    expect(t.home).toBe(`${URL_GIVEN}/boards/${t.board}`);
    expect(readdirSync(dir).sort()).toEqual(["board.json", "boards", "server.json", "tokens.json"]);
    expect(JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "server.json"), "utf8"))).toEqual({ url: URL_GIVEN });

    // The seed stays in its file.
    const seed = readFileSync(join(dir, "boards", `${t.board}.key`), "utf8").trim();
    expect(seed).toMatch(/^[0-9a-f]{64}$/);
    expect(made.out + made.err).not.toContain(seed);
    if (process.platform !== "win32") {
      const mode = (...path: string[]) => statSync(join(dir, ...path)).mode & 0o777;
      expect([mode(), mode("boards"), mode("tokens.json"), mode("boards", `${t.board}.key`)]).toEqual([0o700, 0o700, 0o600, 0o600]);
    }
  });

  test("uses the current directory when it is given none", async () => {
    const dir = scratch();
    expect(await run(["init", "--url", URL_GIVEN], { cwd: dir })).toMatchObject({ code: 0 });
    expect(existsSync(join(dir, "server.json"))).toBe(true);
    expect(ticket((await run(["ticket"], { cwd: dir })).out).home).toStartWith(URL_GIVEN);
  });

  test("without an address, leaves the board without a home record, says how to finish, and can be finished", async () => {
    const dir = scratch();
    const made = await run(["init", dir]);
    expect(made).toMatchObject({ code: 0, out: "" });
    const board = boardIn(dir);
    expect(made.err).toContain(board);
    expect(made.err).toContain("--url");
    expect(JSON.parse(readFileSync(join(dir, "server.json"), "utf8"))).toEqual({});

    const none = await run(["ticket", dir]);
    expect(none).toMatchObject({ code: 1, out: "" });
    expect(none.err).toContain("--url");

    // Running the server signs nothing either.
    const server = await serve(dir);
    expect(server.err()).toContain("no public address");
    expect((await fetch(`${server.origin}/boards/${board}/home`)).status).toBe(503);
    // It has the boards, so the address waits.
    const busy = await run(["init", dir, "--url", URL_GIVEN]);
    expect(busy).toMatchObject({ code: 1, out: "" });
    expect(busy.err).toContain("in use");
    await server.end();
    expect(await run(["ticket", dir])).toMatchObject({ code: 1, out: "" });

    const policy = readFileSync(join(dir, "board.json"), "utf8");
    await listTokens(dir);
    const tokens = readFileSync(join(dir, "tokens.json"), "utf8");
    const finished = await run(["init", dir, "--url", URL_GIVEN]);
    expect(finished).toMatchObject({ code: 0 });
    expect(ticket(finished.out)).toMatchObject({ board, home: `${URL_GIVEN}/boards/${board}` });
    expect((await run(["ticket", dir])).out).toBe(finished.out);
    // Only the address was added.
    expect(readFileSync(join(dir, "board.json"), "utf8")).toBe(policy);
    expect(readFileSync(join(dir, "tokens.json"), "utf8")).toBe(tokens);
  });

  test("a finish that was cut short after the record was signed takes the same address again, and no other", async () => {
    const dir = scratch();
    const first = await run(["init", dir, "--url", URL_GIVEN]);
    writeFileSync(join(dir, "server.json"), "{}\n");
    const other = await run(["init", dir, "--url", "https://other.example.com"]);
    expect(other).toMatchObject({ code: 1, out: "" });
    expect(other.err).toContain(URL_GIVEN);
    // The server does not run on half an answer.
    const half = await run(["serve", dir, "--port", "0"]);
    expect(half.code).toBe(1);
    expect(half.err).toContain(`--url ${URL_GIVEN}`);
    expect(await run(["init", dir, "--url", URL_GIVEN])).toMatchObject({ code: 0, out: first.out });
    expect(JSON.parse(readFileSync(join(dir, "server.json"), "utf8"))).toEqual({ url: URL_GIVEN });
  });

  test("never overwrites a setup, or any part of one", async () => {
    const dir = scratch();
    const first = await run(["init", dir, "--url", URL_GIVEN]);
    for (const args of [["--url", URL_GIVEN], ["--url", "https://other.example.com"], []]) {
      const again = await run(["init", dir, ...args]);
      expect(again).toMatchObject({ code: 1, out: "" });
      expect(again.err).toContain("already");
    }
    expect((await run(["ticket", dir])).out).toBe(first.out);

    for (const name of ["board.json", "tokens.json", "server.json", "boards"]) {
      const part = scratch();
      if (name === "boards") mkdirSync(join(part, name));
      else writeFileSync(join(part, name), "mine");
      const refused = await run(["init", part, "--url", URL_GIVEN]);
      expect(refused).toMatchObject({ code: 1, out: "" });
      expect(refused.err).toContain(name);
      expect(readdirSync(part)).toEqual([name]);
    }
  });

  test("after one that was killed half way, says exactly what to remove, and then works", async () => {
    const dir = scratch();
    for (const name of ["init.unfinished", "tokens.json"]) writeFileSync(join(dir, name), "[]");
    mkdirSync(join(dir, "boards"));
    writeFileSync(join(dir, "notes.txt"), "mine");
    for (const args of [["init", dir, "--url", URL_GIVEN], ["serve", dir], ["ticket", dir]]) {
      const refused = await run(args);
      expect(refused).toMatchObject({ code: 1, out: "" });
      for (const name of ["boards", "tokens.json", "init.unfinished"]) expect(refused.err).toContain(join(dir, name));
      expect(refused.err).not.toContain("board.json");
      expect(refused.err).not.toContain("notes.txt");
    }
    for (const name of ["boards", "tokens.json", "init.unfinished"]) rmSync(join(dir, name), { recursive: true });
    expect(await run(["init", dir, "--url", URL_GIVEN])).toMatchObject({ code: 0 });
  });

  test("leaves nothing behind when any file cannot be written", async () => {
    const dir = scratch();
    // The marker, board.json, tokens.json, server.json and the board's key.
    for (const nth of [1, 2, 3, 4, 5]) {
      const refused = await run(["init", dir, "--url", URL_GIVEN], { failing: `write ${nth}` });
      expectLines(refused, 1);
      expect(refused.out).toBe("");
      expect(refused.err).toContain("ENOSPC");
      expect([nth, ...readdirSync(dir)]).toEqual([nth]);
    }
    expect(await run(["init", dir, "--url", URL_GIVEN])).toMatchObject({ code: 0 });
  });

  test("removes the directories it made when it cannot make the last one", async () => {
    const root = scratch();
    const refused = await run(["init", join(root, "a", "b"), "--url", URL_GIVEN], { failing: "mkdir 2" });
    expectLines(refused, 1);
    expect(refused.err).toContain("ENOSPC");
    expect(readdirSync(root)).toEqual([]);
  });

  test("names what it could not remove after a failure", async () => {
    const dir = scratch();
    const refused = await run(["init", dir, "--url", URL_GIVEN], { failing: "write 3,rm 1" });
    expectLines(refused, 2);
    const left = readdirSync(dir).map((name) => join(dir, name));
    expect(left.sort()).toEqual([join(dir, "board.json"), join(dir, "boards"), join(dir, "init.unfinished"), join(dir, "tokens.json")]);
    for (const path of left) expect(refused.err).toContain(path);
    for (const path of left) rmSync(path, { recursive: true });
    expect(await run(["init", dir, "--url", URL_GIVEN])).toMatchObject({ code: 0 });
  });

  test("signs nothing when server.json cannot take the address", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const refused = await run(["init", dir, "--url", URL_GIVEN], { failing: "write 1" });
    expectLines(refused, 1);
    expect(refused.err).toContain("Nothing was signed");
    expect(readdirSync(dir).sort()).toEqual(["board.json", "boards", "server.json", "tokens.json"]);
    // So another address is still free to take.
    expect(ticket((await run(["init", dir, "--url", "https://other.example.com"])).out).home).toStartWith("https://other.example.com/");
  });

  test("changes nothing on a board when server.json cannot take the address", async () => {
    const dir = scratch();
    await run(["init", dir]);
    // Opening the boards would remove this import, as it does everything else that is due.
    for (const suffix of ["sqlite", "importing"]) writeFileSync(join(dir, "boards", `01JF3Q2Z8X5V7W9Y0A1B2C3D4E.${suffix}`), "");
    // Without the index of a log: SQLite may make that anew for whoever only reads the store. And without the lock of the command itself.
    const stored = () => Object.fromEntries(Object.entries(filesIn(dir)).filter(([name]) => !name.endsWith("-shm") && name !== "edit.lock"));
    const before = stored();
    const refused = await run(["init", dir, "--url", URL_GIVEN], { failing: "write 1" });
    expectLines(refused, 1);
    expect(refused.err).toContain("ENOSPC");
    expect(stored()).toEqual(before);
  });

  // Windows has no such permission, and root is not bound by it.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("gives the address in a directory that it can write to and not list", async () => {
    const dir = scratch();
    await run(["init", dir]);
    chmodSync(dir, 0o300);
    try {
      const given = await run(["init", dir, "--url", URL_GIVEN]);
      expect(given.code, given.err).toBe(0);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(readdirSync(dir).sort()).toEqual(["board.json", "boards", "server.json", "tokens.json"]);
  });

  test("leaves a file of the user's alone, also one called server.json.new", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const mine = join(dir, "server.json.new");
    writeFileSync(mine, "mine");
    for (const failing of ["write 1", "rename 1", undefined]) {
      expect((await run(["init", dir, "--url", URL_GIVEN], { failing })).code).toBe(failing === undefined ? 0 : 1);
      expect(readFileSync(mine, "utf8")).toBe("mine");
      expect(readdirSync(dir).sort()).toEqual(["board.json", "boards", "server.json", "server.json.new", "tokens.json"]);
    }
  });

  test("removes the new server.json that a killed one left, and nothing that is the user's", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const clean = readdirSync(join(dir, "boards")).sort();
    // The last one has the very form of a name that init gives.
    const mine = ["server.json.new", "server.json.1.new", `other.json.${crypto.randomUUID()}.new`, `server.json.${crypto.randomUUID()}.new`];
    for (const name of mine) writeFileSync(join(dir, name), "mine");
    const left = () => readdirSync(dir).filter((name) => name.startsWith("server.json.") && !mine.includes(name));
    const before = new Set<string>();
    for (let i = 0; i < 2; i++) {
      expect((await run(["init", dir, "--url", URL_GIVEN], { failing: "kill 1" })).code).toBe(137);
      expect(left()).toHaveLength(1);
      before.add(left()[0]!);
    }
    expect(before.size).toBe(2);
    // While a server has the directory, an init has no lock, and removes only its own.
    const [killed] = left();
    await withHost(dir, async () => expect((await run(["init", dir, "--url", URL_GIVEN])).err).toContain("is in use"));
    expect(left()).toEqual([killed!]);
    expect((await run(["init", dir, "--url", URL_GIVEN])).code).toBe(0);
    expect(left()).toEqual([]);
    expect(readdirSync(join(dir, "boards")).filter((name) => name.startsWith("init."))).toEqual([]);
    expect(clean.filter((name) => !existsSync(join(dir, "boards", name)))).toEqual([]);
    for (const name of mine) expect(readFileSync(join(dir, name), "utf8")).toBe("mine");
  });

  test("gives the address also when an import was cut short, which opening the boards settles", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const board = boardIn(dir);
    const cut = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    for (const suffix of ["sqlite", "importing"]) writeFileSync(join(dir, "boards", `${cut}.${suffix}`), "");
    const given = await run(["init", dir, "--url", URL_GIVEN]);
    expect(given.code, given.err).toBe(0);
    expect(ticket(given.out).board).toBe(board);
    expect(readdirSync(join(dir, "boards")).filter((name) => name.startsWith(cut))).toEqual([]);
  });

  test("signs nothing when an import that opening the boards finishes is signed for another address", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const board = boardIn(dir);
    const other = "https://other.example.com";
    let imported = "";
    await withHost(
      dir,
      async (host) => {
        imported = (await host.create()).board;
        await host.home(imported);
        // Any receipt says that the import committed.
        expect(await host.send("alice", message(imported, "m1").envelope)).toHaveProperty("ok");
      },
      (id) => `${other}/boards/${id}`,
    );
    writeFileSync(join(dir, "boards", `${imported}.importing`), "");
    const refused = await run(["init", dir, "--url", URL_GIVEN]);
    expectLines(refused, 1);
    expect(refused.err).toContain(`board ${imported} is already signed for ${other}`);
    expect(refused.err).toContain("Nothing was signed");
    expect((await run(["ticket", dir])).err).toContain(`board ${board} has signed no home record`);
    expect(JSON.parse(readFileSync(join(dir, "server.json"), "utf8"))).toEqual({});
    // Nor does the server run without an address on it.
    writeFileSync(join(dir, "boards", `${imported}.importing`), "");
    const served = await run(["serve", dir, "--port", "0"]);
    expectLines(served, 1);
    expect(served.err).toContain(`board ${imported} is signed for ${other}`);
  });

  test("does not say that the same command finishes it when an import is signed for another address", async () => {
    const dir = scratch();
    // One that was cut short after the record was signed.
    await run(["init", dir, "--url", URL_GIVEN]);
    writeFileSync(join(dir, "server.json"), "{}\n");
    const other = "https://other.example.com";
    let imported = "";
    await withHost(
      dir,
      async (host) => {
        imported = (await host.create()).board;
        await host.home(imported);
        expect(await host.send("alice", message(imported, "m1").envelope)).toHaveProperty("ok");
      },
      (id) => `${other}/boards/${id}`,
    );
    writeFileSync(join(dir, "boards", `${imported}.importing`), "");
    const refused = await run(["init", dir, "--url", URL_GIVEN]);
    expectLines(refused, 1);
    expect(refused.err).toContain(`board ${imported} is already signed for ${other}`);
    expect(refused.err).not.toContain("run:");
    // One is signed, only not by this command.
    expect(refused.err).not.toContain("Nothing was signed");
  });

  test("gives no address to a directory with no board left in it", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const boards = join(dir, "boards");
    for (const name of readdirSync(boards)) rmSync(join(boards, name));
    const refused = await run(["init", dir, "--url", URL_GIVEN]);
    expectLines(refused, 1);
    expect(refused.err).toContain("there is no board");
    expect(JSON.parse(readFileSync(join(dir, "server.json"), "utf8"))).toEqual({});
  });

  test("opens the board with its own policy, so a bad one stops it before anything is signed", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const before = filesIn(dir);
    writeFileSync(join(dir, "board.json"), '{"edges":[],"edge":[]}');
    const refused = await run(["init", dir, "--url", URL_GIVEN]);
    expectLines(refused, 1);
    expect(refused.err).toContain(join(dir, "board.json"));
    expect(filesIn(dir)).toEqual(before);
  });

  test("says that the address is permanent when it fails after signing, and the same command finishes it", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const refused = await run(["init", dir, "--url", URL_GIVEN], { failing: "rename 1" });
    expectLines(refused, 2);
    expect(refused.out).toBe("");
    expect(refused.err).toContain("ENOSPC");
    expect(refused.err).toContain(`signed for ${URL_GIVEN}`);
    expect(refused.err).toContain("permanent");
    expect(readdirSync(dir).sort()).toEqual(["board.json", "boards", "server.json", "tokens.json"]);
    const again = shown(refused.err);
    expect(again).toEqual(["init", "--url", URL_GIVEN, dir]);
    const finished = await run(again);
    expect(finished).toMatchObject({ code: 0 });
    expect(ticket(finished.out).home).toStartWith(`${URL_GIVEN}/`);
  });

  test("does not give an address while another command changes the setup, and says so", async () => {
    const dir = scratch();
    await run(["init", dir]);
    await editing(setupPaths(dir), async () => {
      const refused = await run(["init", dir, "--url", URL_GIVEN]);
      expectLines(refused, 1);
      expect(refused.err).toContain(`another command is changing ${dir}`);
    });
    expect(await run(["init", dir, "--url", URL_GIVEN])).toMatchObject({ code: 0 });
  });

  test("prints commands that a shell takes as they are, whatever is in the path", async () => {
    const root = scratch();
    const dir = join(root, "it's $HOME & `co` (1)");
    const printed = /run: (.+)$/m.exec((await run(["init", dir])).err)![1]!.replace("https://<host>", URL_GIVEN);
    const { out, err } = await inShell(printed);
    expect(ticket(out).home, err).toStartWith(URL_GIVEN);
    expect((await run(["ticket", dir])).out).toBe(out);
  });

  test("prints commands that work as they are, also for a path with a space", async () => {
    const root = scratch();
    const dir = join(root, "my team's board");
    const nowhere = shown((await run(["serve", dir])).err.replace("with:", "run:"));
    expect(nowhere).toEqual(["init", dir]);
    const made = await run(nowhere);
    expect(made).toMatchObject({ code: 0 });
    const [finish, next] = made.err.split("\n").filter((line) => line.includes("run:")).map(shown);
    expect(finish).toEqual(["init", "--url", "https://<host>", dir]);
    expect(next).toEqual(["serve", dir]);
    expect(shown((await run(["ticket", dir])).err)).toEqual(finish!);
    const finished = await run(finish!.map((arg) => arg.replace("https://<host>", URL_GIVEN)));
    expect(ticket(finished.out).home).toStartWith(URL_GIVEN);
  });

  test("refuses an address a home locator cannot have, and makes nothing", async () => {
    const dir = join(scratch(), "board");
    for (const url of ["http://boards.example.com", "boards.example.com", "https://boards.example.com/caravanserai", "https://me@boards.example.com"]) {
      const refused = await run(["init", dir, "--url", url]);
      expect(refused).toMatchObject({ code: 2, out: "" });
      expect(refused.err).toContain("--url");
    }
    expect(existsSync(dir)).toBe(false);
  });
});

describe.skipIf(!built)("serve", () => {
  test("serves the tools, the home record, the agent card and the wake stream", async () => {
    const dir = scratch();
    const { out } = await run(["init", dir, "--url", URL_GIVEN]);
    const { board, key, home } = ticket(out);
    await listTokens(dir);
    const server = await serve(dir);
    expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.err()).not.toContain("nobody can connect");
    expect(server.err()).not.toContain("TLS");

    const sent = await call(server.origin, board, ALICE, "send", message(board, "m1"));
    expect(sent.isError ?? false).toBe(false);
    expect(sent.structuredContent).toMatchObject({ board, key, seq: 1, sender: "alice" });
    await expect(call(server.origin, board, "made-up-wrong-token", "inbox", { board })).rejects.toMatchObject({ code: 401 });

    const at = `${server.origin}/boards/${board}`;
    expect(await (await fetch(`${at}/home`)).json()).toMatchObject({ board, key, home });
    expect(JSON.stringify(await (await fetch(`${at}/.well-known/agent-card.json`)).json())).toContain(`${home}/a2a`);
    const listed = await fetch(`${at}/a2a`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ALICE}`, "content-type": "application/json", "A2A-Version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }),
    });
    expect(await listed.json()).toMatchObject({ result: { tasks: [] } });
    expect((await fetch(`${server.origin}/`)).status).toBe(404);

    const socket = new WebSocket(`${at.replace("http", "ws")}/partyline/wake/alice?v=1&token=${ALICE}`);
    const hello = await new Promise((frame, failed) => {
      socket.onmessage = (e) => frame(JSON.parse(String(e.data)));
      socket.onclose = (e) => failed(new Error(`closed with ${e.code}`));
    });
    expect(hello).toBeObject();
    socket.close();

    const ended = await server.end();
    expect(ended.out).toBe("");
    expect(ended.err).not.toContain(ALICE);
  });

  test("takes a token only on the boards it is for", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const other = "made-up-token-for-another-board";
    writeFileSync(
      join(dir, "tokens.json"),
      JSON.stringify([
        { agent: "alice", sha256: await hashToken(ALICE), boards: [board] },
        { agent: "alice", sha256: await hashToken(other), boards: ["01JF3Q2Z8X5V7W9Y0A1B2C3D4E"] },
      ]),
    );
    const server = await serve(dir);
    expect((await call(server.origin, board, ALICE, "inbox", { board })).isError ?? false).toBe(false);
    await expect(call(server.origin, board, other, "inbox", { board })).rejects.toMatchObject({ code: 401 });
  });

  test("refuses a page of another site on the MCP endpoint, and takes one of this machine", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    await listTokens(dir);
    const server = await serve(dir);
    const list = (origin: string) =>
      fetch(`${server.origin}/boards/${board}/mcp`, {
        method: "POST",
        headers: { Origin: origin, Authorization: `Bearer ${ALICE}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const refused = await list("https://app.example");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { message: "Invalid Origin: app.example" } });
    expect((await list("http://localhost:3000")).status).toBe(200);
  });

  test("answers a body that is too large, and does not take in one far over that", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    await listTokens(dir);
    const server = await serve(dir);
    const post = (bytes: number) =>
      fetch(`${server.origin}/boards/${board}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${ALICE}`, "content-type": "application/json" }, body: "x".repeat(bytes) });
    const over = await post(MAX_BODY_BYTES + 1);
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ error: "too_large" });
    // Bun refuses this one itself: an empty 413, or a closed connection.
    const far = await post(2 * MAX_BODY_BYTES + 1).then((r) => r.text(), () => "");
    expect(far).toBe("");
  });

  test("prints the ticket while it runs, and refuses a second server on the directory", async () => {
    const dir = scratch();
    const { out } = await run(["init", dir, "--url", URL_GIVEN]);
    const { board } = ticket(out);
    await listTokens(dir);
    const server = await serve(dir);
    expect(await run(["ticket", dir])).toEqual({ code: 0, out, err: "" });

    const second = await run(["serve", dir, "--port", "0"]);
    expect(second).toMatchObject({ code: 1, out: "" });
    expect(second.err).toContain("in use");
    expect(second.err.trim().split("\n")).toHaveLength(1);
    // The first one goes on.
    expect((await call(server.origin, board, ALICE, "send", message(board, "m1"))).isError ?? false).toBe(false);
  });

  // Windows has no signal to send another process: there `kill` ends it at once.
  test("ends cleanly on SIGINT and SIGTERM, and keeps every write even when it is killed", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    await listTokens(dir);
    const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGKILL", "SIGKILL"] : ["SIGKILL", "SIGINT", "SIGTERM"];
    for (const [i, signal] of signals.entries()) {
      const server = await serve(dir);
      const sent = await call(server.origin, board, ALICE, "send", message(board, `m${i}`));
      // Every write before it is still there.
      expect(sent.structuredContent).toMatchObject({ seq: i + 1 });
      const stream = new WebSocket(`${server.origin.replace("http", "ws")}/boards/${board}/partyline/wake/alice?v=1&token=${ALICE}`);
      const closed = new Promise<number>((r) => (stream.onclose = (e) => r(e.code)));
      await new Promise((r) => (stream.onmessage = r));
      const ended = await server.end(signal);
      const code = await closed;
      if (signal === "SIGKILL") continue;
      expect(ended.code).toBe(0);
      expect(ended.err).toContain("stopped");
      expect(code).toBe(1001);
      // The host closed: SQLite has folded its log away, but on macOS, whose own SQLite keeps the files.
      if (process.platform !== "darwin") expect(readdirSync(join(dir, "boards")).filter((f) => f.endsWith("-wal"))).toEqual([]);
    }
  });

  test("starts on an empty token list, and says that nobody can connect yet and what to do", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const server = await serve(dir);
    expect(server.err()).toContain("nobody can connect");
    expect(server.err()).toContain("tokens.json");
    await expect(call(server.origin, board, ALICE, "inbox", { board })).rejects.toMatchObject({ code: 401 });
  });

  test("waits for a command that is changing the setup, and starts with what it wrote", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const asked = performance.now();
    await (await serve(dir)).end();
    // Well past a normal start, and well before the command gives up.
    const wait = Math.min(6_000, Math.max(2_000, 3 * (performance.now() - asked)));
    let starting: ReturnType<typeof serve> | undefined;
    await editing(setupPaths(dir), async () => {
      starting = serve(dir);
      const first = await Promise.race([starting.then(() => "listening", () => "gone"), Bun.sleep(wait).then(() => "waiting")]);
      expect(first).toBe("waiting");
      await listTokens(dir);
    });
    const server = await starting!;
    expect((await call(server.origin, board, ALICE, "inbox", { board })).isError ?? false).toBe(false);
  });

  // Windows has no signal to send another process.
  test.skipIf(process.platform === "win32")("stops at one signal while it waits for such a command, and does not start", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    const asked = performance.now();
    await (await serve(dir)).end();
    // Well past the start of the wait, and well before it is over.
    const stopAfter = Math.min(6_000, Math.max(4_000, 3 * (performance.now() - asked)));
    const stop = async () => {
      const began = performance.now();
      const stopped = await run(["serve", dir, "--port", "0"], { stopAfter });
      return { stopped, ms: performance.now() - began };
    };
    await editing(setupPaths(dir), async () => {
      let { stopped, ms } = await stop();
      // On a machine that stood still, the signal can come before the command listens for it (130), or after its wait of 10 seconds. Once more, then.
      if (stopped.code === 130 || ms >= 10_000) ({ stopped, ms } = await stop());
      expect(stopped).toEqual({ code: 0, out: "", err: "caravanserai: stopped\n" });
      expect(ms).toBeLessThan(10_000);
    });
  });

  test("takes a row that is added to board.json by hand while it runs", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    await listTokens(dir);
    const server = await serve(dir);
    let sent = 0;
    const send = () => call(server.origin, board, ALICE, "send", { envelope: { v: 1, board, message_id: `m${sent++}`, recipient: "bob", kind: "message", payload: { text: "Good morning." } } });
    expect((await send()).structuredContent).toMatchObject({ error: "no_edge" });
    writeFileSync(join(dir, "board.json"), JSON.stringify({ edges: [...STARTER_POLICY.edges, { subject: "alice", action: "send:message", resource: "bob" }] }));
    await becomes("the message is taken", async () => (await send()).isError !== true);
    expect((await send()).structuredContent).toMatchObject({ board, sender: "alice" });
    // One start: the same process has served it all.
    expect(server.err().split("listening on")).toHaveLength(2);
    expect(server.err()).toContain(`${join(dir, "board.json")}: the version just read is in force\n`);
  });

  test("whoami and list_cards follow board.json while it runs, and a bad file changes neither", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const [alice, bob] = [ALICE, "made-up-token-of-bob"];
    writeFileSync(join(dir, "tokens.json"), JSON.stringify([{ agent: "alice", sha256: await hashToken(alice) }, { agent: "bob", sha256: await hashToken(bob) }]));
    const server = await serve(dir);
    const ask = async (token: string, name: string, args: object = {}) => (await call(server.origin, board, token, name, { board, ...args })).structuredContent as any;
    const edges = async (token: string) => (await ask(token, "whoami")).edges.map((e: any) => `${e.action} ${e.resource}`);
    const ready = async () => (await ask(bob, "list_cards", { role: "ready" })).cards.map((c: any) => c.id);
    const CARDS = ["send:card.claim @board", "send:card.heartbeat @board", "send:card.transition @board"];

    expect(await ask(alice, "whoami")).toEqual({
      agent: "alice",
      board,
      inbox: { cursor: 0, waiting: 0 },
      edges: [{ action: "send:assign", resource: "bob" }, { action: "send:card.create", resource: "@board" }],
      complete: true,
    });
    const card = { v: 1, board, message_id: "c1", recipient: "@board", kind: "card.create", card: { id: "C1" }, payload: { title: "Count the pages" } };
    expect(await ask(alice, "send", { board: undefined, envelope: card })).toMatchObject({ sender: "alice" });
    expect([await edges(bob), await ready()]).toEqual([CARDS, ["C1"]]);

    const path = join(dir, "board.json");
    writeFileSync(path, JSON.stringify({ edges: STARTER_POLICY.edges.filter((e) => e.action !== "send:card.claim") }));
    await becomes("the row is gone", async () => (await edges(bob)).length === 2);
    expect([await edges(bob), await ready()]).toEqual([CARDS.slice(1), []]);
    writeFileSync(path, JSON.stringify({ edges: [...STARTER_POLICY.edges, { subject: "bob", action: "send:mesage", resource: "alice" }] }));
    await becomes("the log has the mistake", () => server.err().includes("so a row you took out of the file still counts"));
    expect([await edges(bob), await ready()]).toEqual([CARDS.slice(1), []]);

    // Once `agent add` says that the server has it, the new agent sees its rows.
    writeFileSync(path, JSON.stringify(STARTER_POLICY));
    const added = await run(["agent", "add", "carol", dir, "--assign-to", "bob", "--client", "claude-code"]);
    expect(added, added.err).toMatchObject({ code: 0 });
    expect(added.err).toContain("the server has confirmed it: carol can connect now");
    expect([await edges(readFileSync(tokenFile("carol"), "utf8").trim()), await ready()]).toEqual([["send:assign bob", ...CARDS], ["C1"]]);
  });

  test("keeps the last token list while the file is bad, says so without its text, and locks everyone out on []", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const path = join(dir, "tokens.json");
    const good = JSON.stringify([{ agent: "alice", sha256: await hashToken(ALICE) }, { agent: "bob", sha256: await hashToken("made-up-token-of-bob") }]);
    writeFileSync(path, good);
    const server = await serve(dir);
    const secret = "made-up-secret-pasted-by-mistake";
    writeFileSync(path, `[{"agent":"alice","token":"${secret}"}]`);
    await becomes("the log has the mistake", () => server.err().includes("The version before it stays in force, so a token you took out of the file still works"));
    expect(server.err()).toContain(`caravanserai: ${path}: static token 0: unknown member`);
    expect(await letIn(server.origin, board, ALICE)).toBe(true);
    // The command reads the file as strictly, and waits for nothing.
    const refused = await run(["token", "revoke", "alice", dir]);
    expectLines(refused, 1);
    expect(refused.err).toContain("unknown member");
    writeFileSync(path, good);
    await becomes("the log says that the list is in force again", () => server.err().includes(`${path}: this is the version in force again\n`));

    writeFileSync(path, "[]");
    for (const token of [ALICE, "made-up-token-of-bob"]) await becomes("nobody is let in", async () => !(await letIn(server.origin, board, token)));
    await becomes("the log says so", () => server.err().includes(`${path}: the version just read is in force. It has no token, so nobody can connect\n`));
    expect(server.err() + refused.err).not.toContain(secret);
  });

  test("keeps its address when server.json changes, and says so once", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const server = await serve(dir);
    const record = async () => (await fetch(`${server.origin}/boards/${board}/home`)).text();
    const before = await record();
    writeFileSync(join(dir, "server.json"), '{"url":"https://other.example.com"}');
    const times = () => server.err().split("keeps the address it started with").length - 1;
    await becomes("the log has it", () => times() > 0);
    await Bun.sleep(3_000);
    expect(times()).toBe(1);
    expect(server.err()).toContain(`${join(dir, "server.json")} has changed. A running server keeps the address`);
    expect(await record()).toBe(before);
  });

  test.skipIf(process.platform === "win32")("refuses a token that was removed while the read of another file never ends, says which one, and stops as ever", async () => {
    /** Whether the server took the new token list before it gave up on the read of `held`. */
    const listFirst = async (held: string): Promise<boolean> => {
      const dir = scratch();
      const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
      await listTokens(dir);
      const server = await serve(dir);
      expect(await letIn(server.origin, board, ALICE)).toBe(true);
      // As a link to a mount whose server is gone: a read of a pipe that nobody writes to does not end.
      const path = join(dir, held);
      rmSync(path);
      expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
      await Bun.sleep(1_000);
      // By hand, and with the command, which the server then confirms.
      if (held === "board.json") writeFileSync(join(dir, "tokens.json"), "[]");
      else expect(await run(["token", "revoke", "alice", dir])).toMatchObject({ code: 0 });
      await becomes("the token is refused", async () => !(await letIn(server.origin, board, ALICE)));
      await becomes("the log says so", () => server.err().includes(`caravanserai: ${path} cannot be read within 5 seconds. `));
      const first = /tokens\.json: the version just read is in force[^]* cannot be read within 5 seconds/.test(server.err());
      const began = performance.now();
      await server.end();
      // The read never ends, so a stop that waited for it would not either. The
      // stop closes the databases too, and a busy disk can take seconds for that.
      expect(performance.now() - began).toBeLessThan(30_000);
      return first;
    };
    for (const held of ["board.json", "server.json"]) {
      // The list does not wait for that read. The 5 seconds can pass before the list has changed, or before the server
      // has looked at it, when the test, the command or the server stands still. A list that waits is late each time.
      let first = false;
      for (let tries = 0; !first && tries < 3; tries++) first = await listFirst(held);
      expect(first, `the server gave up on ${held} before it took the token list, each time`).toBe(true);
    }
  });

  test.skipIf(process.platform === "win32")("goes on at SIGUSR2, which the server of the Bun guide needs, and says that it needs none", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const server = await serve(dir);
    server.signal("SIGUSR2");
    await becomes("the log says so", () => server.err().includes("no signal is needed: this server looks at tokens.json and board.json twice a second"));
    expect((await fetch(`${server.origin}/boards/${board}/home`)).status).toBe(200);
  });

  test("warns about an address other machines can reach", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    const open = await serve(dir, "--host", "0.0.0.0");
    expect(open.err()).toContain("TLS");
    await open.end();
    expect((await serve(dir, "--host", "localhost")).err()).not.toContain("TLS");
  });

  test("names every bad file on a line of its own, and quotes nothing from the token list", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    const secret = "made-up-secret-pasted-by-mistake";
    writeFileSync(join(dir, "tokens.json"), `[{"agent":"alice","token":"${secret}"}]`);
    writeFileSync(join(dir, "board.json"), "[]");
    const both = await run(["serve", dir]);
    expect(both).toMatchObject({ code: 1, out: "" });
    expect(both.err).not.toContain(secret);
    const lines = both.err.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith(`caravanserai: ${join(dir, "board.json")}: `);
    expect(lines[1]).toStartWith(`caravanserai: ${join(dir, "tokens.json")}: `);

    // The directory of the boards is a part like the files.
    rmSync(join(dir, "boards"), { recursive: true });
    const three = await run(["serve", dir]);
    expectLines(three, 3);
    expect(three.err).toStartWith(`caravanserai: ${join(dir, "boards")} is missing\n`);
    expect(three.err).toEndWith(both.err);
    writeFileSync(join(dir, "board.json"), '{"edges":[]}');
    writeFileSync(join(dir, "tokens.json"), "[]");
    const boards = await run(["serve", dir]);
    expectLines(boards, 1);
    expect(boards.err).toContain("boards is missing");
    mkdirSync(join(dir, "boards"));

    rmSync(join(dir, "tokens.json"));
    const missing = await run(["serve", dir]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("tokens.json is missing");
    const nowhere = await run(["serve", join(dir, "nowhere")]);
    expect(nowhere.code).toBe(1);
    expect(shown(nowhere.err.replace("with:", "run:"))).toEqual(["init", join(dir, "nowhere")]);
  });

  test("does not run with an address other than the one the board is signed for", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    writeFileSync(join(dir, "server.json"), '{"url":"https://other.example.com"}');
    const refused = await run(["serve", dir, "--port", "0"]);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toContain(board);
    expect(refused.err).toContain(URL_GIVEN);
  });

  test("signs nothing when any board is signed for another address, whichever comes first", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    // Boards are opened in the order of their IDs, so have one on each side.
    const host = await BoardHost.start({ dir: join(dir, "boards"), wasm: readFileSync(wasmUrl), policy: () => standalonePolicy({ edges: [] }), warn: () => {} });
    const unsigned = ["0".repeat(26), `7${"Z".repeat(25)}`];
    try {
      for (const id of unsigned) await host.create(id);
    } finally {
      await host.close();
    }
    writeFileSync(join(dir, "server.json"), '{"url":"https://other.example.com"}');
    const refused = await run(["serve", dir, "--port", "0"]);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toContain(`board ${board} is signed for ${URL_GIVEN}`);

    const listed = await run(["ticket", dir]);
    expect(listed.out).toMatch(TICKET); // one ticket, of the first board
    for (const id of unsigned) expect(listed.err).toContain(`board ${id} has signed no home record`);

    // So the right address still works for all of them.
    writeFileSync(join(dir, "server.json"), JSON.stringify({ url: URL_GIVEN }));
    await serve(dir);
    const all = (await run(["ticket", dir])).out.trimEnd().split("\n");
    expect(all.map((line) => ticket(`${line}\n`).home)).toEqual([unsigned[0]!, board, unsigned[1]!].map((id) => `${URL_GIVEN}/boards/${id}`));
  });

  test("signs nothing while a store cannot be read, which may be signed for another address", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    let unsigned = "";
    await withHost(dir, async (host) => (unsigned = (await host.create()).board));
    const broken = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const store = join(dir, "boards", `${broken}.sqlite`);
    writeFileSync(store, "not a database, but as long as this line of text is".repeat(100));
    const refused = await run(["serve", dir, "--port", "0"]);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toContain(`board ${broken} cannot be read`);
    expect((await run(["ticket", dir])).err).toContain(`board ${unsigned} has signed no home record`);
    // With every other board signed there is nothing to get wrong, and they are served.
    rmSync(store);
    await (await serve(dir)).end();
    writeFileSync(store, "not a database, but as long as this line of text is".repeat(100));
    expect((await serve(dir)).err()).toContain(`board ${unsigned} is at`);
  });

  test("serves the signed boards when neither of the other two can be opened, so none of them would sign", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    let keyless = "";
    await withHost(dir, async (host) => (keyless = (await host.create()).board));
    rmSync(join(dir, "boards", `${keyless}.key`));
    const broken = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    writeFileSync(join(dir, "boards", `${broken}.sqlite`), "not a database, but as long as this line of text is".repeat(100));
    const server = await serve(dir);
    expect((await fetch(`${server.origin}/boards/${board}/home`)).status).toBe(200);
    for (const id of [keyless, broken]) expect(server.err()).toContain(`board ${id}: open failed`);
    expect((await run(["ticket", dir])).err).toContain(`board ${keyless} has signed no home record`);
  });

  test("takes a home record that spells the same address another way, and leaves it as it is", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const board = boardIn(dir);
    const home = `https://Boards.Example.com:443/boards/${board}`;
    await withHost(dir, (host) => host.home(board), () => home);
    expect(ticket((await run(["init", dir, "--url", URL_GIVEN])).out).home).toBe(home);
    const server = await serve(dir);
    expect(await (await fetch(`${server.origin}/boards/${board}/home`)).json()).toMatchObject({ home });
  });

  test("signs nothing when its port is taken", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    let unsigned = "";
    await withHost(dir, async (host) => (unsigned = (await host.create()).board));
    using taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    expect((await run(["serve", dir, "--port", String(taken.port)])).err).toContain("cannot listen");
    expect((await run(["ticket", dir])).err).toContain(`board ${unsigned} has signed no home record`);
  });

  test("says when its port is taken, and lets the directory go", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    using taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const refused = await run(["serve", dir, "--port", String(taken.port)]);
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(refused.err).toContain(`port ${taken.port}`);
    // What was given as the host could be a secret typed in the wrong place.
    const nowhere = await run(["serve", dir, "--host", "made-up-value.invalid", "--port", "0"]);
    expectLines(nowhere, 1);
    expect(nowhere.err).toContain("cannot listen");
    expect(nowhere.err).not.toContain("made-up-value");
    await serve(dir);
  });
});

describe.skipIf(!built)("ticket", () => {
  test("of a board that has moved names the new home, and so does the server", async () => {
    const dir = scratch();
    const { board, key } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const to = `https://new.example.com/boards/${board}`;
    const [old, next] = await Promise.all(
      [join(dir, "boards"), join(scratch(), "boards")].map((boards) =>
        BoardHost.start({ dir: boards, wasm: readFileSync(wasmUrl), policy: () => standalonePolicy({ edges: [] }), warn: () => {} }),
      ),
    );
    try {
      await old!.move(board, to, await next!.prepareImport(board));
      await old!.releaseKey(board);
    } finally {
      await old!.close();
      await next!.close();
    }

    const moved = await run(["ticket", dir]);
    expect(moved.code).toBe(0);
    expect(ticket(moved.out)).toEqual({ board, key, home: to });
    expect(moved.err).toContain("moved");

    const server = await serve(dir);
    expect(await (await fetch(`${server.origin}/boards/${board}/home`)).json()).toMatchObject({ home: to });
    expect((await fetch(`${server.origin}/boards/${board}/mcp`, { method: "POST" })).status).toBe(409);
  });

  test("changes no file, also after a server that was killed", async () => {
    const dir = scratch();
    const { out } = await run(["init", dir, "--url", URL_GIVEN]);
    // The board's own store, not the locks and logs beside it.
    const stores = () => Object.entries(filesIn(dir)).filter(([name]) => name.endsWith(".sqlite"));
    const [names, before] = [readdirSync(join(dir, "boards")).sort(), stores()];
    expect((await run(["ticket", dir])).out).toBe(out);
    expect([readdirSync(join(dir, "boards")).sort(), stores()]).toEqual([names, before]);

    await listTokens(dir);
    const server = await serve(dir);
    await call(server.origin, boardIn(dir), ALICE, "send", message(boardIn(dir), "m1"));
    await server.end("SIGKILL");
    const killed = stores();
    expect(readdirSync(join(dir, "boards")).some((name) => name.endsWith("-wal"))).toBe(true);
    expect((await run(["ticket", dir])).out).toBe(out);
    expect(stores()).toEqual(killed);
  });

  // Windows has no such modes, and root writes everywhere.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("works where nothing can be written", async () => {
    const dir = scratch();
    const { out } = await run(["init", dir, "--url", URL_GIVEN]);
    const boards = join(dir, "boards");
    const files = readdirSync(boards).map((name) => join(boards, name));
    for (const path of files) chmodSync(path, 0o400);
    chmodSync(boards, 0o500);
    const read = await run(["ticket", dir]);
    chmodSync(boards, 0o700);
    expect(read).toEqual({ code: 0, out, err: "" });
  });

  test("prints one ticket a line, and fails when a board has none", async () => {
    const dir = scratch();
    const first = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const host = await BoardHost.start({ dir: join(dir, "boards"), wasm: readFileSync(wasmUrl), policy: () => standalonePolicy({ edges: [] }) });
    const second = (await host.create()).board;
    await host.close();

    const one = await run(["ticket", dir]);
    expect(one.code).toBe(1);
    expect(ticket(one.out)).toEqual(first);
    expect(one.err).toContain(second);
    // The server has the address, so it signs the record when it starts.
    await (await serve(dir)).end();
    const both = await run(["ticket", dir]);
    expect(both.code).toBe(0);
    expect(both.out.trim().split("\n").map((line) => ticket(`${line}\n`).board)).toEqual([first.board, second].sort());
  });

  test("of a directory with no setup, or with a store it cannot read, is an error", async () => {
    const dir = scratch();
    const none = await run(["ticket", dir]);
    expect(none).toMatchObject({ code: 1, out: "" });
    expect(shown(none.err.replace("with:", "run:"))).toEqual(["init", dir]);
    await run(["init", dir, "--url", URL_GIVEN]);
    writeFileSync(join(dir, "boards", "01JF3Q2Z8X5V7W9Y0A1B2C3D4E.sqlite"), "not a database, but as long as this line of text is".repeat(100));
    const broken = await run(["ticket", dir]);
    expect(broken.code).toBe(1);
    expect(ticket(broken.out).home).toStartWith(URL_GIVEN);
    expect(broken.err).toContain("01JF3Q2Z8X5V7W9Y0A1B2C3D4E");
  });

  test("of a directory that cannot be read is an error of one line, and so is serving it", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const file = join(dir, "board.json");
    const boards = join(dir, "boards");
    rmSync(boards, { recursive: true });
    writeFileSync(boards, "a file");
    for (const args of [["ticket", dir], ["serve", dir, "--port", "0"], ["init", dir, "--url", URL_GIVEN]]) {
      const refused = await run(args);
      expectLines(refused, 1);
      expect(refused.err).toContain(`${boards} cannot be read (ENOTDIR)`);
    }
    // Not "there is no board": nobody can tell.
    const inFile = await run(["ticket", file]);
    expectLines(inFile, 1);
    expect(inFile.err).toContain(`${file} cannot be read (ENOTDIR)`);
  });

  // Windows has no such modes, and root reads everything.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("by another account than the owner's is refused in one line", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    for (const path of [join(dir, "boards"), dir]) {
      chmodSync(path, 0);
      const refused = await run(["ticket", dir]);
      chmodSync(path, 0o700);
      expectLines(refused, 1);
      expect(refused.err).toContain(`${path} cannot be read (EACCES)`);
    }
  });
});

/** A SHA-256, as tokens.json has it. */
const HASH = /[0-9a-f]{64}/;
interface Entry {
  agent: string;
  sha256: string;
  boards?: string[];
  expires_at?: number;
}
const tokensOf = (dir: string) => JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8")) as Entry[];
const edgesOf = (dir: string) => (JSON.parse(readFileSync(join(dir, "board.json"), "utf8")) as typeof STARTER_POLICY).edges;
const both = (dir: string) => [readFileSync(join(dir, "board.json"), "utf8"), readFileSync(join(dir, "tokens.json"), "utf8")];
const tokenFile = (agent: string) => join(home(), ".config", "caravanserai", `${agent}.token`);
/** The token in a file that a command made. */
function tokenIn(path: string): string {
  const text = readFileSync(path, "utf8");
  expect(text).toMatch(/^cvsr_[A-Za-z0-9_-]{43}\n$/);
  return text.trimEnd();
}
/** Whether the server lets the holder of `token` in. */
const letIn = async (origin: string, board: string, token: string) => {
  try {
    return !(await call(origin, board, token, "inbox", { board })).isError;
  } catch (e) {
    expect(e).toMatchObject({ code: 401 });
    return false;
  }
};
/** The text that Windows has for who may open `path`, with a SID or a fixed abbreviation for each. */
function aclOf(path: string): string {
  const saved = join(scratch(), "acl");
  expect(Bun.spawnSync([join(process.env.SystemRoot!, "System32", "icacls.exe"), path, "/save", saved]).exitCode).toBe(0);
  return readFileSync(saved, "utf16le").trimEnd().split("\r\n").at(-1)!;
}
/** Give everyone all rights to `dir` and to what is made in it. */
const openToAll = (dir: string) => {
  if (process.platform === "darwin") expect(Bun.spawnSync(["/bin/chmod", "+a", "everyone allow read,file_inherit", dir]).exitCode).toBe(0);
  if (process.platform !== "win32") return chmodSync(dir, 0o777);
  expect(Bun.spawnSync([join(process.env.SystemRoot!, "System32", "icacls.exe"), dir, "/grant", "*S-1-1-0:(OI)(CI)F"]).exitCode).toBe(0);
};
/** Give `dir` on Windows, and what is made in it, to the user, the system and administrators alone. */
const onlyTheUser = (dir: string) => {
  const rights = [userInfo().username, "*S-1-5-18", "*S-1-5-32-544"].map((who) => `${who}:(OI)(CI)F`);
  expect(Bun.spawnSync([join(process.env.SystemRoot!, "System32", "icacls.exe"), dir, "/inheritance:r", "/grant:r", ...rights]).exitCode).toBe(0);
};
/** Expect that only the user can open the file, and on Windows the system and administrators, whatever its folder allows. */
function expectPrivate(path: string) {
  // macOS lists the entries of an access list below the file.
  if (process.platform === "darwin") expect(Bun.spawnSync(["/bin/ls", "-le", path]).stdout.toString().trimEnd()).not.toContain("\n");
  if (process.platform !== "win32") return expect(statSync(path).mode & 0o777).toBe(0o600);
  const acl = aclOf(path);
  // Protected from the rights of the folder, and three entries: the user, SYSTEM and Administrators.
  expect(acl).toMatch(/^D:P(AI)?(\(A;;FA;;;[^;()]+\)){3}$/);
  expect(acl).toContain(";;;SY)");
  expect(acl).toContain(";;;BA)");
  expect(acl).not.toContain(";;;WD)");
}

describe.skipIf(!built)("agent add", () => {
  test("lets alice and bob in on a new setup, and a card goes from one to the other", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const [policy] = both(dir);
    for (const agent of ["alice", "bob"]) {
      const added = await run(["agent", "add", agent, dir]);
      // The path is the whole result.
      expect(added, added.err).toMatchObject({ code: 0, out: `${tokenFile(agent)}\n` });
      expect(added.err).toContain(board);
      // No rows were added, but it is good to know whose cards bob reads.
      expect(added.err).not.toContain("board.json");
      expect(added.err.includes("Agents that may create cards: alice")).toBe(agent === "bob");
      // The token is in its file and nowhere else, and the list has its hash.
      const token = tokenIn(tokenFile(agent));
      expect(added.out + added.err + both(dir).join("")).not.toContain(token);
      expect(tokensOf(dir).at(-1)).toEqual({ agent, sha256: await hashToken(token), boards: [board] });
    }
    expect(both(dir)[0]).toBe(policy!);

    const server = await serve(dir);
    const send = (agent: string, id: string, kind: string, card: unknown, payload: unknown) =>
      call(server.origin, board, tokenIn(tokenFile(agent)), "send", { envelope: { v: 1, board, message_id: id, recipient: "@board", kind, card, payload } });
    expect((await send("alice", "m1", "card.create", { id: "pages-1" }, { title: "Count the pages" })).structuredContent).toMatchObject({ sender: "alice" });
    expect((await send("bob", "m2", "card.claim", { id: "pages-1", generation: 1 }, { lease_ms: 60_000 })).structuredContent).toMatchObject({ sender: "bob" });
  });

  test("makes a file that only its owner can open, in a folder that is open to all, and under any umask", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const folder = scratch();
    openToAll(folder);
    const path = join(folder, "alice.token");
    expect(await run(["agent", "add", "alice", dir, "--token-file", path])).toMatchObject({ code: 0, out: `${path}\n` });
    expectPrivate(path);
    // Nothing of the making is left beside it.
    expect(readdirSync(folder)).toEqual(["alice.token"]);
    expect(await run(["agent", "add", "bob", dir])).toMatchObject({ code: 0 });
    expectPrivate(tokenFile("bob"));

    if (process.platform === "win32") return;
    for (const [i, umask] of [0, 0o777].entries()) {
      const agent = `carol${i}`;
      const lock = join(dir, "boards", "edit.lock");
      rmSync(join(home(), ".config"), { recursive: true });
      // This command makes the lock again.
      rmSync(lock);
      const added = await run(["agent", "add", agent, dir], { umask });
      expect(added.code, added.err).toBe(0);
      expectPrivate(tokenFile(agent));
      for (const made of [join(home(), ".config"), join(home(), ".config", "caravanserai")]) expect(statSync(made).mode & 0o777).toBe(0o700);
      // The next command has to open the lock.
      expect(statSync(lock).mode & 0o777).toBe(0o600);
    }
  });

  test("writes no token to a file that others could open", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const before = both(dir);
    const folder = scratch();
    openToAll(folder);
    const unusable = "Windows PowerShell, which makes it, cannot be used here";
    const open = "Windows does not say that it is closed to other users";
    const failures =
      process.platform === "win32"
        ? { "none 1": unusable, "policy 1": unusable, "spawn 1": unusable, "skip 1": unusable, "everyone 1": open, "inherit 1": open, "nolist 1": "Its file system may keep no access lists. Say another place with --token-file", "torn 1": "Windows error 0x" }
        : { "modes 1": "its file system keeps no file modes", ...(process.platform === "darwin" && { "spawn 1": "chmod" }) };
    for (const [failing, says] of Object.entries(failures)) {
      const refused = await run(["agent", "add", "carol", dir, "--token-file", join(folder, "carol.token")], { failing });
      expectLines(refused, 1);
      expect(refused.out).toBe("");
      expect(refused.err).toContain("no token was written");
      expect(refused.err).toContain(says);
      expect([failing, ...readdirSync(folder)]).toEqual([failing]);
      expect(both(dir)).toEqual(before);
    }
  });

  // There a file takes the rights of its folder, and these may change later. A
  // program that opened it before it was closed could go on reading it.
  test.skipIf(process.platform !== "win32")("on Windows makes the file closed, before the token is in it, and with no other file beside it", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const folder = scratch();
    openToAll(folder);
    const path = join(folder, "alice.token");
    const hold = `${path}.hold`;
    writeFileSync(hold, "");
    const added = run(["agent", "add", "alice", dir, "--token-file", path], { failing: "hold 1" });
    try {
      // Until it is there, or the command has ended without it.
      let done = false;
      void added.then(() => (done = true));
      while (!existsSync(path) && !done) await Bun.sleep(20);
      expectPrivate(path);
      expect(statSync(path).size).toBe(0);
      expect(readdirSync(folder).sort()).toEqual(["alice.token", "alice.token.hold"]);
    } finally {
      // Or the program that waits for this keeps the file open.
      rmSync(hold);
      await added;
    }
    expect(await added).toMatchObject({ code: 0, out: `${path}\n` });
    tokenIn(path);
    expectPrivate(path);
  });

  // Nobody else is in the list then, but the folder decides who will be.
  test.skipIf(process.platform !== "win32")("on Windows writes no token to a file that takes rights from its folder, whoever these let in", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const folder = scratch();
    onlyTheUser(folder);
    const refused = await run(["agent", "add", "carol", dir, "--token-file", join(folder, "carol.token")], { failing: "inherit 1" });
    expectLines(refused, 1);
    expect(refused.err).toContain("Windows does not say that it is closed to other users");
    expect(readdirSync(folder)).toEqual([]);
  });

  test("writes over nothing, and through no link", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const before = both(dir);
    const refuse = async (path: string, says: string) => {
      const refused = await run(["agent", "add", "carol", dir, "--token-file", path]);
      expectLines(refused, 1);
      expect(refused.out).toBe("");
      expect(refused.err).toContain(says);
      // It could be a token, typed in the wrong place.
      expect(refused.err).not.toContain(path);
      expect(both(dir)).toEqual(before);
    };
    const folder = scratch();
    const file = join(folder, "mine");
    writeFileSync(file, "mine");
    await refuse(file, "already exists");
    expect(readFileSync(file, "utf8")).toBe("mine");
    await refuse(folder, "already exists");
    await refuse(join(folder, "nowhere", "carol.token"), "does not exist");
    // A junction on Windows, where anyone can make one.
    const linked = join(scratch(), "linked");
    symlinkSync(folder, linked, "junction");
    await refuse(join(linked, "carol.token"), "is a link");
    if (process.platform !== "win32") {
      const dangling = join(folder, "dangling");
      symlinkSync(join(folder, "target"), dangling);
      await refuse(dangling, "already exists");
    }
    expect(existsSync(join(folder, "target"))).toBe(false);
    if (process.platform === "win32") {
      await refuse(join(folder, "carol:token"), "a file name cannot have a colon");
      // One that was not there yet when the command looked.
      const late = join(folder, "late");
      const refused = await run(["agent", "add", "carol", dir, "--token-file", late], { failing: "raced 1" });
      expectLines(refused, 1);
      expect(refused.err).toContain("Windows error 0x80070050");
      expect(readFileSync(late, "utf8")).toBe("mine");
      expect(both(dir)).toEqual(before);
    }

    // The path that is not from the command line is named.
    mkdirSync(join(home(), ".config", "caravanserai"), { recursive: true });
    writeFileSync(tokenFile("carol"), "mine");
    const there = await run(["agent", "add", "carol", dir]);
    expectLines(there, 1);
    expect(there.err).toContain(`${tokenFile("carol")} already exists`);
    expect(there.err).toContain("--token-file");
  });

  test("gives a new agent the rows to claim cards, and says whose cards it reads", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const added = await run(["agent", "add", "carol", dir]);
    expect(added, added.err).toMatchObject({ code: 0 });
    const rows = ["send:card.claim", "send:card.heartbeat", "send:card.transition"].map((action) => ({ subject: "carol", action, resource: "@board" }));
    expect(edgesOf(dir)).toEqual([...STARTER_POLICY.edges, ...rows]);
    expect(added.err).toContain("added to board.json: carol send:card.claim @board, ");
    expect(added.err).toContain("Agents that may create cards: alice.");
  });

  test("gives what the options say, and no row twice", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const options = ["--cards", "claim,create", "--assign-from", "alice,dave", "--assign-to", "bob"];
    const added = await run(["agent", "add", "carol", dir, ...options]);
    expect(added, added.err).toMatchObject({ code: 0 });
    const board = (action: string) => ({ subject: "carol", action, resource: "@board" });
    const edges = [
      ...STARTER_POLICY.edges,
      ...["send:card.claim", "send:card.heartbeat", "send:card.transition", "send:card.create"].map(board),
      { subject: "alice", action: "send:assign", resource: "carol" },
      { subject: "dave", action: "send:assign", resource: "carol" },
      { subject: "carol", action: "send:assign", resource: "bob" },
    ];
    expect(edgesOf(dir)).toEqual(edges);
    // Nobody has heard of dave.
    expect(added.err).toContain("an agent that --assign-from names has no token and no other row");
    expect(added.err).not.toContain("--assign-to names");

    // With the rows there already, the policy is not even written.
    writeFileSync(join(dir, "tokens.json"), "[]");
    rmSync(tokenFile("carol"));
    const again = await run(["agent", "add", "carol", dir, ...options], { failing: "rename 2" });
    expect(again, again.err).toMatchObject({ code: 0 });
    expect(again.err).not.toContain("added to board.json");
    expect(edgesOf(dir)).toEqual(edges);

    const none = await run(["agent", "add", "erin", dir, "--cards", "none"]);
    expect(none, none.err).toMatchObject({ code: 0 });
    expect(edgesOf(dir)).toEqual(edges);
    expect(none.err).not.toContain("create cards");

    // Both options make the same row.
    const itself = await run(["agent", "add", "frank", dir, "--cards", "none", "--assign-from", "frank", "--assign-to", "frank"]);
    expect(itself, itself.err).toMatchObject({ code: 0 });
    expect(edgesOf(dir)).toEqual([...edges, { subject: "frank", action: "send:assign", resource: "frank" }]);
  });

  test("refuses a second token for the same board, and prints the command that replaces the first", async () => {
    const dir = scratch();
    await run(["init", dir]);
    await run(["agent", "add", "alice", dir]);
    const before = both(dir);
    const path = join(scratch(), "second.token");
    const refused = await run(["agent", "add", "alice", dir, "--token-file", path]);
    expectLines(refused, 1);
    expect(refused.err).toContain("alice already has a token");
    expect(refused.err).toContain("If the file with that token is not in the default place, name it with --token-file");
    expect(refused.err).not.toContain(path);
    expect(shown(refused.err)).toEqual(["token", "rotate", "alice", dir]);
    expect(both(dir)).toEqual(before);
  });

  test("prints commands that work for an agent whose ID starts with a dash", async () => {
    const dir = scratch();
    await run(["init", dir]);
    // PowerShell takes such a word apart at the dot, unless it is quoted.
    const agent = "-bob.x:y";
    const path = join(scratch(), "bob.token");
    const add = ["agent", "add", "--token-file", path, "--", agent, dir];
    expect(await run(add)).toMatchObject({ code: 0, out: `${path}\n` });
    const old = tokensOf(dir)[0]!.sha256;
    const refused = await run(add);
    expectLines(refused, 1);
    // It is run as it is, and gets as far as the name of the file, which this ID cannot be.
    const line = /run: (.+)$/m.exec(refused.err)![1]!;
    expect((await inShell(line)).err).toContain("this agent ID cannot be a file name");
    // Where npm installed it, PowerShell passes the words on through a script.
    if (process.platform === "win32") {
      expect(line).toStartWith(PROGRAM);
      expect((await inShell(`& { ${PROGRAM} $args }${line.slice(PROGRAM.length)}`)).err).toContain("this agent ID cannot be a file name");
    }
    const [token, rotate, ...rest] = shown(refused.err);
    expect(await run([token!, rotate!, "--token-file", path, ...rest])).toMatchObject({ code: 0, out: `${path}\n` });
    expect(tokensOf(dir)).toMatchObject([{ agent }]);
    expect(tokensOf(dir)[0]!.sha256).not.toBe(old);
  });

  test("takes the place of a token that has expired", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const sha256 = "a".repeat(64);
    writeFileSync(join(dir, "tokens.json"), JSON.stringify([{ agent: "alice", sha256, expires_at: 1_000_000_000_000 }, { agent: "bob", sha256: "b".repeat(64), expires_at: 1_000_000_000_000 }]));
    expect(await run(["agent", "add", "alice", dir])).toMatchObject({ code: 0 });
    // Only the agent's own go.
    expect(tokensOf(dir).map(({ agent }) => agent)).toEqual(["bob", "alice"]);
    expect(tokensOf(dir)[1]!.sha256).not.toBe(sha256);
  });

  test("binds the token to the board, asks which when there are several, and gives a second one for another", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    const first = boardIn(dir);
    let second = "";
    await withHost(dir, async (host) => (second = (await host.create()).board));
    const asks = await run(["agent", "add", "alice", dir]);
    expectLines(asks, 1);
    for (const board of [first, second]) expect(asks.err).toContain(board);
    expect(asks.err).toContain("--board");
    const unknown = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const wrong = await run(["agent", "add", "alice", dir, "--board", unknown]);
    expectLines(wrong, 1);
    expect(wrong.err).toContain(first);
    expect(wrong.err).not.toContain(unknown);
    expect(tokensOf(dir)).toEqual([]);

    expect(await run(["agent", "add", "alice", dir, "--board", first])).toMatchObject({ code: 0 });
    await signBoards(dir);
    // The first token's file is in the way, and the error says what a second one needs.
    const inTheWay = await run(["agent", "add", "alice", dir, "--board", second]);
    expectLines(inTheWay, 1);
    expect(inTheWay.err).toContain("--token-file");
    const path = join(home(), "alice-2.token");
    expect(await run(["agent", "add", "alice", dir, "--board", second, "--token-file", path])).toMatchObject({ code: 0 });
    expect(tokensOf(dir).map(({ boards }) => boards)).toEqual([[first], [second]]);
    // For one that already has the first, only the second is open.
    expect(await run(["agent", "add", "carol", dir, "--board", first])).toMatchObject({ code: 0 });
    const before = both(dir);
    const partly = await run(["agent", "add", "carol", dir, "--board", `${second},${first}`]);
    expectLines(partly, 1);
    expect(partly.err).toContain(`carol already has a token for board ${first}, and no token gets more boards later`);
    expect(partly.err).toContain(`run this again with --board ${second} and a file of its own`);
    expect(partly.err).not.toContain("rotate");
    expect(both(dir)).toEqual(before);
    expect(await run(["token", "revoke", "carol", dir])).toMatchObject({ code: 0 });

    expect(await run(["agent", "add", "bob", dir, "--board", `${second},${first}`])).toMatchObject({ code: 0 });
    expect(tokensOf(dir)[2]!.boards).toEqual([second, first]);

    const server = await serve(dir);
    expect([await letIn(server.origin, first, tokenIn(tokenFile("alice"))), await letIn(server.origin, second, tokenIn(tokenFile("alice")))]).toEqual([true, false]);
    expect([await letIn(server.origin, first, tokenIn(path)), await letIn(server.origin, second, tokenIn(path))]).toEqual([false, true]);
  });

  test("stops before it writes when a board cannot take a token", async () => {
    // One whose agents have none.
    const iroh = scratch();
    await run(["init", iroh]);
    const key = Buffer.from(await crypto.subtle.exportKey("raw", ((await crypto.subtle.generateKey("Ed25519", true, ["sign"])) as CryptoKeyPair).publicKey)).toString("base64url");
    await withHost(iroh, (host) => host.home(boardIn(iroh)), () => `iroh:ed25519:${key}`);
    // One that is gone, and one that nobody can read.
    const empty = scratch();
    await run(["init", empty]);
    for (const name of readdirSync(join(empty, "boards"))) rmSync(join(empty, "boards", name));
    const broken = scratch();
    await run(["init", broken]);
    writeFileSync(join(broken, "boards", "01JF3Q2Z8X5V7W9Y0A1B2C3D4E.sqlite"), "not a database, but as long as this line of text is".repeat(100));
    const moved = scratch();
    await run(["init", moved, "--url", URL_GIVEN]);
    const other = await BoardHost.start({ dir: join(scratch(), "boards"), wasm: readFileSync(wasmUrl), policy: () => standalonePolicy({ edges: [] }), warn: () => {} });
    const id = boardIn(moved);
    await withHost(moved, async (host) => host.move(id, `https://new.example.com/boards/${id}`, await other.prepareImport(id)));
    await other.close();

    for (const [dir, says] of [
      [iroh, '"peers"'],
      [empty, "there is no board in"],
      [broken, "board 01JF3Q2Z8X5V7W9Y0A1B2C3D4E cannot be read"],
      [moved, `moved away: ${id}`],
    ] as const) {
      const before = both(dir);
      const refused = await run(["agent", "add", "carol", dir]);
      expectLines(refused, 1);
      expect(refused.err).toContain(says);
      expect(both(dir)).toEqual(before);
      expect(existsSync(tokenFile("carol"))).toBe(false);
    }
    // With no address that a client could take, there is no setup either.
    const setup = await run(["agent", "add", "carol", iroh, "--client", "claude-code"]);
    expectLines(setup, 1);
    expect(setup).toMatchObject({ out: "" });
    expect(setup.err).toContain('"peers"');
    expect(setup.err).not.toContain("mcpServers");

    // The moved board is in the directory, so the error does not say that it is not, with another beside it too.
    let live = "";
    await withHost(moved, async (host) => (live = (await host.create()).board));
    for (const asked of [id, `${live},${id}`]) {
      const refused = await run(["agent", "add", "carol", moved, "--board", asked]);
      expectLines(refused, 1);
      expect(refused.err).toContain(`--board names a board that has moved away: ${id}`);
      expect(tokensOf(moved)).toEqual([]);
    }
    // A board that is named twice counts once.
    await signBoards(moved);
    expect(await run(["agent", "add", "carol", moved, "--board", `${live},${live}`])).toMatchObject({ code: 0 });
    expect(tokensOf(moved)).toMatchObject([{ agent: "carol", boards: [live] }]);
  });

  test("makes a token for the boards that are named while another cannot be read", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const board = boardIn(dir);
    const broken = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    writeFileSync(join(dir, "boards", `${broken}.sqlite`), "not a database, but as long as this line of text is".repeat(100));
    const before = both(dir);
    // Named, or perhaps the one that is meant.
    for (const options of [["--board", broken], ["--board", `${board},${broken}`], []]) {
      const refused = await run(["agent", "add", "carol", dir, ...options]);
      expectLines(refused, 1);
      expect(refused.err).toContain(`board ${broken} cannot be read, so nothing was changed`);
      expect(both(dir)).toEqual(before);
    }
    expect(await run(["agent", "add", "carol", dir, "--board", board])).toMatchObject({ code: 0 });
    expect(tokensOf(dir)).toMatchObject([{ agent: "carol", boards: [board] }]);

    // Not even one is left that can be read.
    rmSync(join(dir, "boards", `${board}.sqlite`));
    const none = await run(["agent", "add", "dave", dir, "--board", board]);
    expectLines(none, 1);
    expect(none.err).toContain("--board names a board that is not in");
  });

  test("takes an agent whose ID reads as a path when the directory is given too", async () => {
    const dir = scratch();
    await run(["init", dir]);
    for (const [i, agent] of [".bob", "/team/bob", "../bob"].entries()) {
      const alone = await run(["agent", "add", agent, "--token-file", join(home(), "bob")], { cwd: dir });
      expect(alone).toMatchObject({ code: 2, out: "" });
      expect(alone.err).toContain("give the directory after it");
      // No file gets a name from it.
      const refused = await run(["agent", "add", agent, dir]);
      expectLines(refused, 1);
      expect(refused.err).toContain("this agent ID cannot be a file name. Say where the token goes with --token-file");
      expect(await run(["agent", "add", agent, dir, "--token-file", join(home(), `bob-${i}`)])).toMatchObject({ code: 0 });
      expect(tokensOf(dir).at(-1)!.agent).toBe(agent);
    }
  });

  test("ends the token when it is told to, and needs a file name for an agent that makes none", async () => {
    const dir = scratch();
    await run(["init", dir]);
    expect(await run(["agent", "add", "alice", dir, "--expires-in", "90d"])).toMatchObject({ code: 0 });
    expect(Math.abs(tokensOf(dir)[0]!.expires_at! - (Date.now() + 90 * 86_400_000))).toBeLessThan(60_000);
    expect(await run(["agent", "add", "bob", dir, "--expires-in", "never"])).toMatchObject({ code: 0 });
    expect(tokensOf(dir)[1]).not.toHaveProperty("expires_at");

    const refused = await run(["agent", "add", "team/carol", dir]);
    expectLines(refused, 1);
    expect(refused.err).toContain("--token-file");
    expect(refused.err).not.toContain("carol");
    expect(await run(["agent", "add", "team/carol", dir, "--token-file", join(home(), "carol")])).toMatchObject({ code: 0 });
  });

  test("when it is killed, leaves no token that works, and the next run says what is in the way", async () => {
    // At the rename of board.json, and at that of tokens.json.
    for (const failing of ["kill 1", "kill 2"]) {
      const dir = scratch();
      await run(["init", dir]);
      expect((await run(["agent", "add", "carol", dir], { failing })).code).toBe(137);
      expect(tokensOf(dir)).toEqual([]);
      const refused = await run(["agent", "add", "carol", dir]);
      expectLines(refused, 1);
      expect(refused.err).toContain(tokenFile("carol"));
      rmSync(tokenFile("carol"));
      expect(await run(["agent", "add", "carol", dir])).toMatchObject({ code: 0 });
      expect(edgesOf(dir)).toHaveLength(STARTER_POLICY.edges.length + 3);
      expect(tokensOf(dir)[0]!.sha256).toBe(await hashToken(tokenIn(tokenFile("carol"))));
      rmSync(tokenFile("carol"));
    }
  });

  test("when a file cannot be written, leaves no token and says which rows are there", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const [policy, tokens] = both(dir);
    // The token, board.json and tokens.json. On Windows another program writes the token.
    const failures = process.platform === "win32" ? ["torn 1", "write 1", "rename 1", "write 2", "rename 2"] : ["write 1", "write 2", "rename 1", "write 3", "rename 2"];
    for (const [i, failing] of failures.entries()) {
      const refused = await run(["agent", "add", "carol", dir], { failing });
      const rows = i > 2;
      expectLines(refused, rows ? 2 : 1);
      expect(refused.out).toBe("");
      expect(refused.err).toContain(failing === "torn 1" ? "no token was written" : "ENOSPC");
      expect(refused.err.includes("carol can do nothing with them until it has a token")).toBe(rows);
      expect(existsSync(tokenFile("carol"))).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(["board.json", "boards", "server.json", "tokens.json"]);
      expect(both(dir)[1]).toBe(tokens!);
      if (rows) writeFileSync(join(dir, "board.json"), policy!);
      else expect(both(dir)[0]).toBe(policy!);
    }
  });

  test("when tokens.json cannot be written, says that the rows count for a token the agent already has", async () => {
    const dir = scratch();
    await run(["init", dir]);
    await run(["agent", "add", "alice", dir]);
    let second = "";
    await withHost(dir, async (host) => (second = (await host.create()).board));
    const add = ["agent", "add", "alice", dir, "--board", second, "--cards", "claim", "--token-file", join(home(), "alice-2.token")];
    const refused = await run(add, { failing: "rename 2" });
    expectLines(refused, 2);
    expect(edgesOf(dir)).toHaveLength(STARTER_POLICY.edges.length + 3);
    expect(refused.err).toContain("the new rows are in board.json already. alice has a token that works, so they count for that one already. Take them out if they should not");
    expect(refused.err).not.toContain("can do nothing");
  });

  test("keeps every entry when eight run at once", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const agents = Array.from({ length: 8 }, (_, i) => `agent-${i}`);
    const all = await Promise.all(agents.map((agent) => run(["agent", "add", agent, dir])));
    expect(all.map(({ code, err }) => [code, err.includes("another command")])).toEqual(agents.map(() => [0, false]));
    expect(tokensOf(dir).map(({ agent }) => agent).sort()).toEqual(agents);
    for (const { agent, sha256 } of tokensOf(dir)) expect(await hashToken(tokenIn(tokenFile(agent)))).toBe(sha256);
    expect(edgesOf(dir)).toHaveLength(STARTER_POLICY.edges.length + 24);
  });

  test("beside a running server, waits until that lets the agent in", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const server = await serve(dir);
    const added = await run(["agent", "add", "alice", dir]);
    expect(added, added.err).toMatchObject({ code: 0, out: `${tokenFile("alice")}\n` });
    expect(added.err).toContain("the server has confirmed it: alice can connect now");
    expect(await letIn(server.origin, board, tokenIn(tokenFile("alice")))).toBe(true);
    await becomes("the log names the list", () => server.err().includes(`${join(dir, "tokens.json")}: the version just read is in force, with 1 token\n`));
  });

  test("eight at once beside a running server all let their agent in", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const server = await serve(dir);
    const agents = Array.from({ length: 8 }, (_, i) => `agent-${i}`);
    const all = await Promise.all(agents.map((agent) => run(["agent", "add", agent, dir])));
    expect(all.map(({ code, err }) => [code, err.includes("another command")])).toEqual(agents.map(() => [0, false]));
    for (const agent of agents) {
      const token = tokenIn(tokenFile(agent));
      await becomes(`${agent} is let in`, () => letIn(server.origin, board, token));
    }
  });
});

/** What stands between empty lines in `err`: the texts to paste. */
const pasted = (err: string) => [...err.matchAll(/(?<=\n\n)[\s\S]*?(?=\n\n)/g)].map((m) => m[0]).filter((text) => !text.startsWith("caravanserai: "));
const SHELL = process.platform === "win32" ? "powershell" : "posix";
const CONNECT = "https://docs.the40thieves.dev/caravanserai/connect#set-up-the-client";

describe.skipIf(!built)("agent add, for the agent's client", () => {
  test("prints the setup of each one whole, on stderr and without the token", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const url = `${URL_GIVEN}/boards/${board}/mcp`;
    for (const { name, title, variable, block, setup } of CLIENTS) {
      const added = await run(["agent", "add", name, dir, "--client", name]);
      const file = tokenFile(name);
      expect(added, added.err).toMatchObject({ code: 0, out: `${file}\n` });
      expect(added.err).not.toContain(tokenIn(file));
      expect(added.err).toContain(`\ncaravanserai: the setup of ${title}. `);
      const text = setup({ url, tokenFile: file, stdio: STDIO });
      expect(pasted(added.err)).toEqual([text, ...(variable === undefined ? [] : [setVariable(SHELL, variable, quote(file))])]);
      const parse = { json: JSON.parse, toml: Bun.TOML.parse, yaml: parseYaml, bash: (line: string) => line.split(" ") }[block.split(" ")[0]!]!;
      expect(JSON.stringify(parse(text))).toContain(JSON.stringify(url));
      expect(added.err).toEndWith(`\ncaravanserai: more: ${CONNECT}\n`);
      expect(added.err.includes(". If the file is there already, add this to what it has:\n\n")).toBe(name !== "codex");
      expect(added.err).not.toContain("no public address");
      // Said before the setup, as a setup that is pasted with the same names can take the place of another board.
      const names = variable === undefined ? "the name of the entry, caravanserai. With" : `two names: that of the entry, caravanserai, and that of the variable, ${variable}, which is also in the command after it. `;
      expect(added.err.split(text)[0]).toContain(`if the client has another board already, in the setup below first change ${names}`);
      expect(added.err.includes("the other board can get this token")).toBe(variable !== undefined);
      expect(added.err.includes("_TOKEN. With")).toBe(name === "grok-build");
      // That app gets its environment elsewhere, so its command is only for a start from a shell.
      const how = { "grok-build": "Set that to the token where the app gets its environment. Only if you start the app from a shell, run this there first:", "claude-desktop": undefined }[name] ?? "In the shell that starts it, run:";
      if (variable !== undefined) expect(added.err).toContain(`caravanserai: it takes the token from ${variable}. ${how}\n`);
    }
  });

  test("says where to connect and how to set the variable when no client is named, and takes no other name", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const before = both(dir);
    const refused = await run(["agent", "add", "carol", dir, "--client", "made-up-value"]);
    expect(refused).toMatchObject({ code: 2, out: "" });
    expect(refused.err).toStartWith("caravanserai: --client must be claude-code, codex, copilot, gemini-cli, grok-build, grok-cli, opencode, hermes or claude-desktop. ");
    expect(refused.err).not.toContain("made-up-value");
    expect(both(dir)).toEqual(before);
    expect(existsSync(tokenFile("carol"))).toBe(false);

    const added = await run(["agent", "add", "carol", dir]);
    expect(added, added.err).toMatchObject({ code: 0, out: `${tokenFile("carol")}\n` });
    expect(added.err.trimEnd().split("\n").slice(-3)).toEqual([
      `caravanserai: its client connects to ${URL_GIVEN}/boards/${board}/mcp. The setup of each client: ${CONNECT}`,
      `caravanserai: if the client has another board already, give this entry another name than that one, and use another variable than BOARD_TOKEN: ${CONNECT.replace(/#.*/, "#two-boards-in-one-client")}`,
      `caravanserai: most clients take the token from a variable. In the shell that starts the client, run: ${setVariable(SHELL, "BOARD_TOKEN", quote(tokenFile("carol")))}`,
    ]);
    expect(added.err).not.toContain("{");
    expect(added.err).not.toContain(tokenIn(tokenFile("carol")));
  });

  test("names this machine and the default port while the board has no address", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const url = `http://127.0.0.1:8787/boards/${boardIn(dir)}/mcp`;
    const local = "caravanserai: the board has no public address, so this is for a client on this machine alone. http://127.0.0.1:8787 is where serve listens by default. If serve says another port when it starts, or another loopback address such as [::1], put that in its place, or the client sends the token to whatever listens on this one. A client on another machine needs a board with a public https address\n";
    const added = await run(["agent", "add", "carol", dir]);
    expect(added.err).toContain(`its client connects to ${url}. The setup of each client: ${CONNECT}\n${local}`);
    const named = await run(["agent", "add", "dave", dir, "--client", "gemini-cli"]);
    expect(JSON.parse(pasted(named.err)[0]!).mcpServers.caravanserai.httpUrl).toBe(url);
    // Before the setup, so that nobody pastes the wrong address first.
    expect(named.err.split(pasted(named.err)[0]!)[0]).toContain(local);
  });

  test("prints a command that gives the variable the token, whatever is in the path", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const folder = join(scratch(), "it's $HOME [1]");
    mkdirSync(folder);
    for (const [agent, variable, options] of [["alice", "BOARD_TOKEN", []], ["bob", "BOARD_AUTH", ["--client", "grok-build"]]] as const) {
      const file = join(folder, `${agent}.token`);
      const added = await run(["agent", "add", agent, dir, "--token-file", file, ...options]);
      expect(added, added.err).toMatchObject({ code: 0, out: `${file}\n` });
      const line = options.length > 0 ? pasted(added.err)[1]! : /In the shell that starts the client, run: (.+)$/m.exec(added.err)![1]!;
      const { out, err } = await inShell(`${line}; ${process.platform === "win32" ? `$env:${variable}` : `printf '%s\\n' "$${variable}"`}`);
      expect(out, err).toBe(`${tokenIn(file)}\n`);
    }
  });

  test("prints a setup for a local command that reaches the board, from a path with a space", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const board = boardIn(dir);
    const folder = join(scratch(), "my tokens");
    mkdirSync(folder);
    const server = await serve(dir);
    const added = await run(["agent", "add", "alice", dir, "--client", "claude-desktop", "--token-file", join(folder, "alice.token")]);
    expect(added, added.err).toMatchObject({ code: 0 });
    // After the answer of the server.
    expect(added.err).toMatch(/alice can connect now\n(caravanserai: .+\n){2}caravanserai: the setup of Claude Desktop\. Open Settings > Developer > Edit Config, /);
    expect(added.err).toContain("caravanserai: it reads the token from its file. It needs Node 22.18 or newer (in version 23, from 23.6)\n");
    const { command, args } = JSON.parse(pasted(added.err)[0]!.replace("http://127.0.0.1:8787", server.origin)).mcpServers.caravanserai as { command: string; args: string[] };
    expect(command).toBe("node");
    expect(args[1]).toBe(`${server.origin}/boards/${board}/mcp`);
    if (process.platform === "win32") expect(args.join("")).not.toContain("\\");
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: NODE ?? process.execPath, args }));
      expect((await client.callTool({ name: "inbox", arguments: { board } })).structuredContent).toMatchObject({ items: [] });
    } finally {
      await client.close();
    }
  });

  test("sets up the first board of the token, and gives the address of each other one", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    const first = boardIn(dir);
    let second = "";
    await withHost(dir, async (host) => (second = (await host.create()).board));
    await signBoards(dir);
    const other = `caravanserai: the token is also for board ${first}. Give it an entry with a name of its own, and this URL: ${URL_GIVEN}/boards/${first}/mcp\n`;
    // In the order that --board has them, which is not that of their IDs.
    const added = await run(["agent", "add", "carol", dir, "--board", `${second},${first}`, "--client", "claude-code"]);
    expect(added, added.err).toMatchObject({ code: 0 });
    expect(added.err.match(/mcpServers/g)).toHaveLength(1);
    expect(JSON.parse(pasted(added.err)[0]!).mcpServers.caravanserai.url).toBe(`${URL_GIVEN}/boards/${second}/mcp`);
    expect(added.err.split("the token is also for board")).toHaveLength(2);
    expect(added.err).toContain(other);
    expect((await run(["agent", "add", "dave", dir, "--board", `${second},${first}`])).err).toContain(other);
  });

  test("makes no token for an address that the board is not signed for, also while the server runs", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    const board = boardIn(dir);
    const settings = join(dir, "server.json");
    const before = both(dir);
    const refuses = async (text: string, says: string) => {
      writeFileSync(settings, text);
      const refused = await run(["agent", "add", "carol", dir, "--client", "claude-code"]);
      expectLines(refused, 1);
      expect(refused).toMatchObject({ out: "" });
      expect(refused.err).toContain(says);
      expect(refused.err).not.toContain("mcpServers");
      expect(both(dir)).toEqual(before);
      expect(existsSync(tokenFile("carol"))).toBe(false);
    };
    const wrong = [
      ['{ "url": "https://other.example.com" }', `board ${board} is signed for ${URL_GIVEN}, not for https://other.example.com. `],
      ["{}", `${settings} has no url, but board ${board} is signed for ${URL_GIVEN}. `],
    ] as const;
    for (const [text, says] of wrong) await refuses(text, says);
    // A server that runs has the address it started with, and would confirm the token.
    writeFileSync(settings, JSON.stringify({ url: URL_GIVEN }));
    await serve(dir);
    for (const [text, says] of wrong) await refuses(text, says);
    writeFileSync(settings, JSON.stringify({ url: URL_GIVEN }));
    const added = await run(["agent", "add", "carol", dir, "--client", "claude-code"]);
    expect(added, added.err).toMatchObject({ code: 0, out: `${tokenFile("carol")}\n` });
    expect(JSON.parse(pasted(added.err)[0]!).mcpServers.caravanserai.url).toBe(`${URL_GIVEN}/boards/${board}/mcp`);
  });

  test("makes no token for an address that the board has not signed yet, until serve has started with it", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const board = boardIn(dir);
    const settings = join(dir, "server.json");
    const before = both(dir);
    const add = () => run(["agent", "add", "carol", dir]);
    // It keeps running without the address, and would confirm the token.
    const old = await serve(dir);
    writeFileSync(settings, JSON.stringify({ url: URL_GIVEN }));
    const refused = await add();
    expectLines(refused, 1);
    expect(refused).toMatchObject({ out: "" });
    expect(refused.err).toContain(`${settings} has the url ${URL_GIVEN}, but board ${board} is not signed for it yet, so nothing was changed. `);
    expect(both(dir)).toEqual(before);
    expect(existsSync(tokenFile("carol"))).toBe(false);
    await old.end();
    await serve(dir);
    const added = await add();
    expect(added, added.err).toMatchObject({ code: 0 });
    expect(added.err).toContain(`its client connects to ${URL_GIVEN}/boards/${board}/mcp. `);
  });

  test("makes no token for a board without an address while another board has signed one", async () => {
    const dir = scratch();
    await run(["init", dir, "--url", URL_GIVEN]);
    const signed = boardIn(dir);
    let unsigned = "";
    await withHost(dir, async (host) => (unsigned = (await host.create()).board));
    writeFileSync(join(dir, "server.json"), "{}");
    const before = both(dir);
    const refused = await run(["agent", "add", "carol", dir, "--board", unsigned]);
    expectLines(refused, 1);
    expect(refused).toMatchObject({ out: "" });
    expect(refused.err).toContain(`server.json has no url, but board ${signed} is signed for ${URL_GIVEN}. `);
    // With a wrong one serve does not start either, so a restart is no way out.
    writeFileSync(join(dir, "server.json"), JSON.stringify({ url: "https://wrong.example.com" }));
    const wrong = await run(["agent", "add", "carol", dir, "--board", unsigned]);
    expectLines(wrong, 1);
    expect(wrong).toMatchObject({ out: "" });
    expect(wrong.err).toContain(`board ${signed} is signed for ${URL_GIVEN}, not for https://wrong.example.com. `);
    expect(both(dir)).toEqual(before);
    expect(existsSync(tokenFile("carol"))).toBe(false);
  });

  test("changes nothing when server.json has a mistake or is missing", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const settings = join(dir, "server.json");
    const before = both(dir);
    for (const [text, says] of [['{ "url": "http://boards.example.com" }', `${settings}: url must start with https://`], [undefined, `${settings} is missing`]] as const) {
      if (text === undefined) rmSync(settings);
      else writeFileSync(settings, text);
      const refused = await run(["agent", "add", "carol", dir]);
      expectLines(refused, 1);
      expect(refused).toMatchObject({ out: "", err: `caravanserai: ${says}\n` });
      expect(both(dir)).toEqual(before);
      expect(existsSync(tokenFile("carol"))).toBe(false);
    }
  });
});

describe.skipIf(!built)("agent list", () => {
  test("prints a line for each token, and for each agent that only board.json names", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const board = boardIn(dir);
    const hash = (digit: string) => digit.repeat(64);
    writeFileSync(
      join(dir, "tokens.json"),
      JSON.stringify([
        { agent: "alice", sha256: hash("a"), boards: [board], expires_at: 4_000_000_000_000 },
        { agent: "alice", sha256: hash("b"), boards: [board, "01JF3Q2Z8X5V7W9Y0A1B2C3D4E"] },
        { agent: "carol", sha256: hash("c"), expires_at: 1_000_000_000_000 },
        { agent: "carol", sha256: hash("d"), boards: [] },
      ]),
    );
    writeFileSync(
      join(dir, "board.json"),
      JSON.stringify({
        edges: [...STARTER_POLICY.edges, { subject: "*", action: "send:message", resource: "*" }, { subject: "alice", action: "send:message", resource: "dave" }],
        peers: [{ machine: `ed25519:${"A".repeat(43)}`, agents: ["erin"] }],
      }),
    );
    const listed = await run(["agent", "list", dir]);
    expect(listed).toEqual({
      code: 0,
      err: "",
      out: [
        `alice\taaaaaaaa\t${board}\t2096-10-02T07:06:40.000Z`,
        `alice\tbbbbbbbb\t${board},01JF3Q2Z8X5V7W9Y0A1B2C3D4E\tnever`,
        "carol\tcccccccc\t*\texpired",
        "carol\tdddddddd\t-\tnever",
        "bob\t-\t-\t-",
        "dave\t-\t-\t-",
        "",
      ].join("\n"),
    });
    expect(listed.out).not.toMatch(HASH);
    // It only reads, and says nothing of a server.
    await withHost(dir, async () => expect(await run(["agent", "list"], { cwd: dir })).toEqual(listed));
    expect(existsSync(join(dir, "boards", "edit.lock"))).toBe(false);
  });

  test("prints the tokens when board.json is bad, and then fails", async () => {
    const dir = scratch();
    await run(["init", dir]);
    await listTokens(dir);
    writeFileSync(join(dir, "board.json"), "{");
    const listed = await run(["agent", "list", dir]);
    expectLines(listed, 1);
    expect(listed.out).toStartWith("alice\t");
    expect(listed.err).toContain(join(dir, "board.json"));
  });

  test("on an empty list says how to add an agent", async () => {
    const dir = scratch();
    await run(["init", dir]);
    writeFileSync(join(dir, "board.json"), '{"edges":[]}');
    const listed = await run(["agent", "list", dir]);
    expect(listed).toMatchObject({ code: 0, out: "" });
    expect(shown(listed.err)).toEqual(["agent", "add", "<agent>", dir]);
  });
});

/** The start of the SHA-256 of a token, as the commands show it. */
const idFor = async (token: string) => (await hashToken(token)).slice(0, 8);

/** Run the command in `args` beside a host, and answer for the server: as soon as tokens.json has changed, `answer` runs until the command ends. It gets what board.json and tokens.json had before. */
async function answered(dir: string, args: string[], answer: (before: string[]) => void): Promise<Result> {
  let result: Result | undefined;
  await withHost(dir, async () => {
    const before = both(dir);
    const command = run(args).then((r) => (result = r));
    await becomes("the list is changed", () => result !== undefined || both(dir)[1] !== before[1]);
    while (!result) {
      try {
        answer(before);
      } catch {
        // Windows, while the command reads the file.
      }
      await Bun.sleep(20);
    }
    await command;
  });
  return result!;
}

describe.skipIf(!built)("a token file in the folder of the boards", () => {
  test("is refused before anything is written, however the path is spelled: the server removes files there", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    const boards = join(dir, "boards");
    const linked = join(scratch(), "link");
    symlinkSync(dir, linked, "junction");
    await listTokens(dir);
    const before = both(dir);
    const names = () => readdirSync(boards).filter((name) => name !== "edit.lock").sort();
    const files = names();
    const paths = [join(boards, "in-force.json"), join(boards, "in-force.json.new"), join(boards, "in-force"), join(linked, "boards", "in-force.json"), ...(process.platform === "win32" ? [join(dir, "BOARDS", "IN-FORCE.JSON")] : [])];
    for (const path of paths) {
      for (const args of [["agent", "add", "carol", dir], ["token", "rotate", "alice", dir]]) {
        const refused = await run([...args, "--token-file", path]);
        expectLines(refused, 1);
        expect(refused.err).toContain("the folder of the file that --token-file names is where the boards are");
        expect(refused.err).not.toContain("in-force");
        expect(both(dir)).toEqual(before);
        expect(names()).toEqual(files);
      }
    }
    // The folder above is not theirs.
    expect(await run(["agent", "add", "carol", dir, "--board", board, "--token-file", join(dir, "carol.token")])).toMatchObject({ code: 0 });
  });
});

describe.skipIf(!built)("a change that another program undoes while the command waits", () => {
  const say = (dir: string) => writeInForce(join(dir, "boards"), readFileSync(join(dir, "tokens.json")), readFileSync(join(dir, "board.json")));
  /** Run a command beside a server that has left word. Once the command asks, `undo` runs, and the server takes what is there then. */
  async function undone(dir: string, args: string[], undo: () => void) {
    const file = join(dir, "boards", "in-force.json");
    say(dir);
    const running = run(args);
    await becomes("the command asks", () => !existsSync(file));
    undo();
    say(dir);
    return running;
  }

  test("is no success of agent add when an old board.json comes back without its rows", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const policy = join(dir, "board.json");
    const old = readFileSync(policy);
    const added = await undone(dir, ["agent", "add", "carol", dir], () => writeFileSync(policy, old));
    expect(added).toMatchObject({ code: 1, out: `${tokenFile("carol")}\n` });
    expect(added.err).toContain(`${policy} was changed again since, and no longer says what this command wrote`);
    expect(added.err).toContain("carol has its token, and lacks a row that is listed above. Put it back in the file");
    expect(added.err).not.toContain("can connect now");
    expect(added.err).not.toContain("run this again");
  });

  // None of these is what the command would say of the old token.
  for (const [what, edit] of [
    ["has lost its end", ({ expires_at: _, ...entry }: any) => [entry]],
    ["has a later end", (entry: any) => [{ ...entry, expires_at: entry.expires_at + 60_000 }]],
    ["is gone from the list", () => []],
  ] as const) {
    test(`is no success of token rotate when the old token ${what}`, async () => {
      const dir = scratch();
      await run(["init", dir]);
      expect(await run(["agent", "add", "alice", dir])).toMatchObject({ code: 0 });
      const path = join(dir, "tokens.json");
      const rotated = await undone(dir, ["token", "rotate", "alice", dir, "--keep-old", "1h"], () => {
        const [old, ...others] = tokensOf(dir);
        expect([typeof old!.expires_at, others.length]).toEqual(["number", 1]);
        writeFileSync(path, JSON.stringify([...edit(old), ...others]));
      });
      expect(rotated).toMatchObject({ code: 1, out: `${tokenFile("alice")}\n` });
      expect(rotated.err).toContain(`${path} was changed again since, and no longer says what this command wrote.`);
      expect(rotated.err).not.toContain("the server has confirmed it");
      expect(rotated.err).not.toContain("works until");
    });
  }

  test("is reported by a second token revoke when the token has come back, without the name", async () => {
    for (const option of [false, true]) {
      const dir = scratch();
      await run(["init", dir]);
      const path = join(dir, "tokens.json");
      const [gone, other] = [await hashToken("made-up-1"), await hashToken("made-up-2")];
      const kept = `[{"agent":"alice","sha256":"${other}"}]`;
      writeFileSync(path, option ? kept : "[]");
      const args = ["token", "revoke", "alice", dir, ...(option ? ["--id", gone.slice(0, 8)] : [])];
      const again = await undone(dir, args, () => writeFileSync(path, `[{"agent":"alice","sha256":"${gone}"}]`));
      expect(again).toMatchObject({ code: 1, out: "" });
      expect(again.err).toContain(`${path} was changed since, and such a token is in it now. Run this again to remove it`);
      if (!option) expect(again.err).not.toContain("alice");
      expect(again.err).not.toContain("the server has the list as it is now in force");
    }
  });
});

describe.skipIf(!built)("a change that the server has not in force as the command made it", () => {
  test("is no success when an old copy of the list was saved over it, whatever the command", async () => {
    const dir = scratch();
    await run(["init", dir]);
    await listTokens(dir);
    const bob = join(home(), "bob.token");
    expect(await run(["agent", "add", "bob", dir, "--token-file", bob])).toMatchObject({ code: 0 });
    for (const args of [["agent", "add", "carol", dir], ["token", "rotate", "bob", dir, "--token-file", bob], ["token", "revoke", "alice", dir]]) {
      let saved: string | undefined;
      const undone = await answered(dir, args, ([policy, tokens]) => {
        // A rotation is undone too when both tokens are in the list.
        saved ??= args[1] === "rotate" ? JSON.stringify([...(JSON.parse(tokens!) as Entry[]), ...tokensOf(dir).filter(({ agent }) => agent === "bob")]) : tokens!;
        writeFileSync(join(dir, "tokens.json"), saved);
        writeInForce(join(dir, "boards"), Buffer.from(saved), Buffer.from(policy!));
      });
      expect(undone.code, undone.err).toBe(1);
      expect(undone.err).toContain(`${join(dir, "tokens.json")} was changed again since, and no longer says what this command wrote.`);
      expect(undone.err).not.toContain("the server has confirmed it");
    }
  });

  test("is not confirmed for a new agent while the server has the old policy", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const added = await answered(dir, ["agent", "add", "carol", dir], ([policy]) => writeInForce(join(dir, "boards"), readFileSync(join(dir, "tokens.json")), Buffer.from(policy!)));
    expect(added, added.err).toMatchObject({ code: 0 });
    expect(added.err).toContain("added to board.json: carol ");
    expect(added.err).toContain("has not confirmed this within 10 seconds. Until it takes the change, it may refuse this token.");
    expect(added.err).not.toContain("the server has confirmed it");
  });
});

describe.skipIf(!built)("token rotate", () => {
  /** A setup with a token for alice, and that token. */
  async function withAlice(...options: string[]) {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    expect(await run(["agent", "add", "alice", dir, ...options])).toMatchObject({ code: 0 });
    return { dir, board, old: tokenIn(tokenFile("alice")) };
  }

  test("puts the new token in the same file, and ends the old one", async () => {
    const { dir, board, old } = await withAlice();
    writeFileSync(join(dir, "board.json"), "not looked at");
    const rotated = await run(["token", "rotate", "alice", dir]);
    expect(rotated, rotated.err).toMatchObject({ code: 0, out: `${tokenFile("alice")}\n` });
    const token = tokenIn(tokenFile("alice"));
    expect(token).not.toBe(old);
    expectPrivate(tokenFile("alice"));
    expect(readdirSync(join(home(), ".config", "caravanserai"))).toEqual(["alice.token"]);
    expect(tokensOf(dir)).toEqual([{ agent: "alice", sha256: await hashToken(token), boards: [board] }]);
    for (const secret of [old, token]) expect(rotated.err).not.toContain(secret);
    expect(rotated.err).toContain(`the old one, ${await idFor(old)}, is out of tokens.json`);
    expect(rotated.err).toContain(`no server was seen on ${dir}`);
    expect(rotated.err).not.toContain("another file");

    writeFileSync(join(dir, "board.json"), '{"edges":[]}');
    const server = await serve(dir);
    expect([await letIn(server.origin, board, old), await letIn(server.origin, board, token)]).toEqual([false, true]);
  });

  test("keeps the old one for as long as it is told to, and prints the command that ends it sooner", async () => {
    const { dir, board, old } = await withAlice();
    const rotated = await run(["token", "rotate", "alice", dir, "--keep-old", "24h"]);
    expect(rotated, rotated.err).toMatchObject({ code: 0, out: `${tokenFile("alice")}\n` });
    const token = tokenIn(tokenFile("alice"));
    const [first, second] = tokensOf(dir);
    expect(first).toMatchObject({ agent: "alice", sha256: await hashToken(old), boards: [board] });
    expect(Math.abs(first!.expires_at! - (Date.now() + 86_400_000))).toBeLessThan(60_000);
    expect(second).toEqual({ agent: "alice", sha256: await hashToken(token), boards: [board] });
    expect(rotated.err).toContain(`works until ${new Date(first!.expires_at!).toISOString()}`);

    const server = await serve(dir);
    expect([await letIn(server.origin, board, old), await letIn(server.origin, board, token)]).toEqual([true, true]);
    await server.end();
    const revoke = shown(rotated.err);
    expect(revoke).toEqual(["token", "revoke", "--id", await idFor(old), "alice", dir]);
    expect(await run(revoke)).toMatchObject({ code: 0, out: "" });
    expect(tokensOf(dir)).toEqual([second!]);
  });

  test("beside a running server, waits until that takes the new token and refuses the old one", async () => {
    const { dir, board, old } = await withAlice();
    const server = await serve(dir);
    const rotated = await run(["token", "rotate", "alice", dir]);
    expect(rotated, rotated.err).toMatchObject({ code: 0, out: `${tokenFile("alice")}\n` });
    expect(rotated.err).toContain("the server has confirmed it: the new token works, and the old one is refused");
    const token = tokenIn(tokenFile("alice"));
    expect([await letIn(server.origin, board, old), await letIn(server.origin, board, token)]).toEqual([false, true]);

    // With an overlap the server knows the end of the old one, so there is a time to name.
    const kept = await run(["token", "rotate", "alice", dir, "--keep-old", "1h"]);
    expect(kept, kept.err).toMatchObject({ code: 0, out: `${tokenFile("alice")}\n` });
    expect(kept.err).toContain("the server has confirmed it: the new token works\n");
    expect(kept.err).toContain(`works until ${new Date(tokensOf(dir)[0]!.expires_at!).toISOString()}`);
    expect([await letIn(server.origin, board, token), await letIn(server.origin, board, tokenIn(tokenFile("alice")))]).toEqual([true, true]);
  });

  test("beside a server that does not confirm it, fails unless the old token may still work", async () => {
    const { dir } = await withAlice();
    // A host with no such file stands for a server of an older build.
    await withHost(dir, async () => {
      const rotated = await run(["token", "rotate", "alice", dir]);
      expect(rotated).toMatchObject({ code: 1, out: `${tokenFile("alice")}\n` });
      const until = "Until it takes the change, it may take the old token and refuse the new one, and so every program that reads the file.";
      expect(rotated.err).toContain(`a server has ${dir} open, and has not confirmed this within 10 seconds. ${until}`);
      expect(rotated.err).toContain("waiting for the server to confirm it");
      expect(rotated.err).not.toContain("the server has confirmed it");

      const kept = await run(["token", "rotate", "alice", dir, "--keep-old", "1h"]);
      expect(kept, kept.err).toMatchObject({ code: 0, out: `${tokenFile("alice")}\n` });
      expect(kept.err).toContain(until);
      expect(kept.err).toContain("has an end in tokens.json, which the server may not know yet");
      expect(kept.err).not.toMatch(/works until|\d{4}-\d\d-\d\dT/);
    });
  });

  test("makes the file when there is none and says who is locked out, and leaves one with any other content", async () => {
    const { dir, old } = await withAlice();
    const path = join(home(), "new.token");
    writeFileSync(path, "mine\n");
    const before = both(dir);
    const refused = await run(["token", "rotate", "alice", dir, "--token-file", path]);
    expectLines(refused, 1);
    expect(refused.err).toContain(`does not hold the token ${await idFor(old)}`);
    expect(refused.err).not.toContain(path);
    expect(readFileSync(path, "utf8")).toBe("mine\n");
    expect(both(dir)).toEqual(before);
    expect(existsSync(`${path}.new`)).toBe(false);

    rmSync(path);
    const rotated = await run(["token", "rotate", "alice", dir, "--token-file", path]);
    expect(rotated, rotated.err).toMatchObject({ code: 0, out: `${path}\n` });
    expect(tokensOf(dir)[0]!.sha256).toBe(await hashToken(tokenIn(path)));
    expectPrivate(path);
    // The file with the old one is still where it was, and what it holds is dead.
    expect(tokenIn(tokenFile("alice"))).toBe(old);
    expect(rotated.err).toContain("the file that --token-file names was not there, so it is new. Programs that read the old token from another file are locked out now, and need the new one");
    expect(rotated.err).not.toContain(path);

    // With an overlap that comes later, and beside a server once that has confirmed it.
    rmSync(path);
    const kept = await run(["token", "rotate", "alice", dir, "--token-file", path, "--keep-old", "1h"]);
    expect(kept.err).toContain("are locked out when that one ends, and need the new one");
    writeFileSync(join(dir, "tokens.json"), JSON.stringify(tokensOf(dir).slice(1)));
    rmSync(path);
    await serve(dir);
    const beside = await run(["token", "rotate", "alice", dir, "--token-file", path]);
    expect(beside, beside.err).toMatchObject({ code: 0 });
    expect(beside.err).toContain("are locked out now, and need the new one");
  });

  // The test after this one does it with a real file of another user, but only root can make one.
  test.skipIf(process.platform === "win32")("leaves the file of another user alone and changes nothing", async () => {
    const { dir, old } = await withAlice();
    const before = both(dir);
    const refused = await run(["token", "rotate", "alice", dir], { failing: "owner 1" });
    expectLines(refused, 1);
    expect(refused.out).toBe("");
    expect(refused.err).toContain(`${tokenFile("alice")} belongs to another user`);
    expect(both(dir)).toEqual(before);
    expect(tokenIn(tokenFile("alice"))).toBe(old);
    expect(readdirSync(join(home(), ".config", "caravanserai"))).toEqual(["alice.token"]);
  });

  test.skipIf(process.getuid?.() !== 0)("as root, leaves the file of another user alone and changes nothing, and replaces a file of root", async () => {
    const { dir, old } = await withAlice();
    const file = tokenFile("alice");
    const before = both(dir);
    chownSync(file, 1001, 1001);
    for (const keep of [[], ["--keep-old", "1h"]]) {
      const refused = await run(["token", "rotate", "alice", dir, ...keep]);
      expectLines(refused, 1);
      expect(refused.out).toBe("");
      expect(refused.err).toContain(`${file} belongs to another user`);
      expect(refused.err).toContain("Run this as that user, or name a new file with --token-file");
      expect(both(dir)).toEqual(before);
      expect(tokenIn(file)).toBe(old);
      expect(statSync(file).uid).toBe(1001);
      expect(readdirSync(join(home(), ".config", "caravanserai"))).toEqual(["alice.token"]);
    }
    chownSync(file, 0, 0);
    expect(await run(["token", "rotate", "alice", dir])).toMatchObject({ code: 0, out: `${file}\n` });
    expect(tokensOf(dir)[0]!.sha256).toBe(await hashToken(tokenIn(file)));

    // The other way out.
    chownSync(file, 1001, 1001);
    const path = join(home(), "new.token");
    expect(await run(["token", "rotate", "alice", dir, "--token-file", path])).toMatchObject({ code: 0, out: `${path}\n` });
    expect(statSync(path).uid).toBe(0);
    expectPrivate(path);
  });

  test.skipIf(process.platform === "win32")("says so when other users could open the old file, as they cannot open the new one", async () => {
    const { dir } = await withAlice();
    const file = tokenFile("alice");
    for (const options of [[], ["--keep-old", "1h", "--id"]]) {
      for (const mode of [0o640, 0o600]) {
        chmodSync(file, mode);
        const which = options.length > 0 ? [await idFor(tokenIn(file))] : [];
        const rotated = await run(["token", "rotate", "alice", dir, ...options, ...which]);
        expect(rotated, rotated.err).toMatchObject({ code: 0, out: `${file}\n` });
        const says = `the old file was open to other users (mode 640), and the new one is not. If one of them needs the token, such as a daemon that runs as another user, let that user read ${file} again`;
        expect(rotated.err.includes(says), rotated.err).toBe(mode === 0o640);
        expect(rotated.err.includes("open to other users")).toBe(mode === 0o640);
        expectPrivate(file);
      }
    }
  });

  // Windows has no such mode, and root enters every folder.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("repeats no first argument that it does not know when the folder of the tokens cannot be entered, and nor does agent add", async () => {
    const { dir } = await withAlice();
    const folder = join(home(), ".config", "caravanserai");
    chmodSync(folder, 0);
    const [unknown, known, added] = [await run(["token", "rotate", "made-up-value", dir]), await run(["token", "rotate", "alice", dir]), await run(["agent", "add", "made-up-value", dir])];
    chmodSync(folder, 0o700);
    for (const refused of [unknown, known, added]) {
      expectLines(refused, 1);
      expect(refused.err).not.toContain("made-up-value");
    }
    // The list comes first.
    expect(unknown.err).toContain("that agent has no token in");
    for (const { err } of [known, added]) expect(err).toContain(`${folder} cannot be read (EACCES)`);
  });

  test("asks which token when several work, and repeats no ID that it does not know", async () => {
    const { dir, board, old } = await withAlice();
    const other = "made-up-second-token";
    writeFileSync(join(dir, "tokens.json"), JSON.stringify([...tokensOf(dir), { agent: "alice", sha256: await hashToken(other) }, { agent: "bob", sha256: "b".repeat(64) }]));
    const asks = await run(["token", "rotate", "alice", dir]);
    expectLines(asks, 1);
    for (const token of [old, other]) expect(asks.err).toContain(await idFor(token));
    expect(asks.err).toContain("--id");
    for (const command of ["rotate", "revoke"]) {
      const unknown = await run(["token", command, "alice", dir, "--id", "0123456789abcdef"]);
      expectLines(unknown, 1);
      expect(unknown.err).toContain(await idFor(old));
      expect(unknown.err).not.toContain("01234567");
    }
    expect(await run(["token", "rotate", "alice", dir, "--id", await idFor(old)])).toMatchObject({ code: 0 });
    // Each keeps what it had: the other one is still good on every board.
    expect(tokensOf(dir)).toEqual([
      { agent: "alice", sha256: await hashToken(other) },
      { agent: "bob", sha256: "b".repeat(64) },
      { agent: "alice", sha256: await hashToken(tokenIn(tokenFile("alice"))), boards: [board] },
    ]);
  });

  test("counts no token that is for no board, and leaves its entry", async () => {
    const { dir, old } = await withAlice();
    const nowhere = { agent: "alice", sha256: "a".repeat(64), boards: [] };
    writeFileSync(join(dir, "tokens.json"), JSON.stringify([nowhere, ...tokensOf(dir)]));
    const refused = await run(["token", "rotate", "alice", dir, "--id", "aaaaaaaa"]);
    expectLines(refused, 1);
    expect(refused.err).toContain("alice has no token with that ID that still works");
    const again = await run(["agent", "add", "alice", dir]);
    expect(shown(again.err)).toEqual(["token", "rotate", "alice", dir]);
    expect(await run(["token", "rotate", "alice", dir])).toMatchObject({ code: 0 });
    expect(tokensOf(dir)).toMatchObject([nowhere, { agent: "alice", sha256: await hashToken(tokenIn(tokenFile("alice"))) }]);
    expect(tokensOf(dir)).toHaveLength(2);
    expect(tokenIn(tokenFile("alice"))).not.toBe(old);

    writeFileSync(join(dir, "tokens.json"), JSON.stringify([nowhere]));
    const none = await run(["token", "rotate", "alice", dir]);
    expectLines(none, 1);
    expect(shown(none.err)).toEqual(["agent", "add", "alice", dir]);
  });

  test("leaves a file with .new after its name alone when another agent's token is in it", async () => {
    const { dir } = await withAlice();
    const next = `${tokenFile("alice")}.new`;
    expect(await run(["agent", "add", "bob", dir, "--token-file", next])).toMatchObject({ code: 0 });
    const [token, before] = [tokenIn(next), both(dir)];
    const refused = await run(["token", "rotate", "alice", dir]);
    expectLines(refused, 1);
    expect(refused.err).toContain(`${next} holds the token ${await idFor(token)} of bob, which works, and is left as it is`);
    expect(refused.err).not.toContain("cut short");
    expect(refused.err).not.toContain(`to ${tokenFile("alice")}`);
    expect(tokenIn(next)).toBe(token);
    expect(both(dir)).toEqual(before);
  });

  test("leaves a file with .new after its name alone when a second token of the agent is in it", async () => {
    const { dir, old } = await withAlice();
    const next = `${tokenFile("alice")}.new`;
    expect(await run(["agent", "add", "bob", dir, "--token-file", next])).toMatchObject({ code: 0 });
    // As with a second board: both tokens work, and neither has an end.
    writeFileSync(join(dir, "tokens.json"), JSON.stringify(tokensOf(dir).map((entry) => ({ ...entry, agent: "alice" }))));
    const [token, before] = [tokenIn(next), both(dir)];
    for (const id of [[], ["--id", await idFor(old)]]) {
      const refused = await run(["token", "rotate", "alice", dir, ...id]);
      expectLines(refused, 1);
      expect(refused.err).toContain(`${next} holds the token ${await idFor(token)} of alice, which works, and is left as it is`);
      expect(refused.err).not.toContain("cut short");
    }
    expect([tokenIn(tokenFile("alice")), tokenIn(next)]).toEqual([old, token]);
    expect(both(dir)).toEqual(before);
  });

  test("asks for an end when the old token has one, and drops the agent's expired entries alone", async () => {
    const { dir, old } = await withAlice("--expires-in", "90d");
    const past = 1_000_000_000_000;
    writeFileSync(join(dir, "tokens.json"), JSON.stringify([{ agent: "alice", sha256: "a".repeat(64), expires_at: past }, { agent: "bob", sha256: "b".repeat(64), expires_at: past }, ...tokensOf(dir)]));
    const refused = await run(["token", "rotate", "alice", dir]);
    expectLines(refused, 1);
    expect(refused.err).toContain("--expires-in");
    expect(tokenIn(tokenFile("alice"))).toBe(old);
    expect(await run(["token", "rotate", "alice", dir, "--expires-in", "30d"])).toMatchObject({ code: 0 });
    expect(tokensOf(dir).map(({ agent }) => agent)).toEqual(["bob", "alice"]);
    expect(Math.abs(tokensOf(dir)[1]!.expires_at! - (Date.now() + 30 * 86_400_000))).toBeLessThan(60_000);

    const none = await run(["token", "rotate", "bob", dir]);
    expectLines(none, 1);
    expect(shown(none.err)).toEqual(["agent", "add", "bob", dir]);
  });

  test("when it is killed, leaves every token that works in a file, and the next run says where", async () => {
    const path = tokenFile;
    for (const keep of [[], ["--keep-old", "1h"]]) {
      const { dir, old } = await withAlice();
      const [, before] = both(dir);
      // Before tokens.json: nothing has changed but a file that works nowhere.
      expect((await run(["token", "rotate", "alice", dir, ...keep], { failing: "kill 1" })).code).toBe(137);
      expect(both(dir)[1]).toBe(before!);
      expect(tokenIn(path("alice"))).toBe(old);
      const first = await run(["token", "rotate", "alice", dir, ...keep]);
      expectLines(first, 1);
      expect(first.err).toContain(`${path("alice")}.new exists`);
      expect(first.err).toContain("remove it");
      rmSync(`${path("alice")}.new`);

      // After it: the new token works, and is beside its place.
      expect((await run(["token", "rotate", "alice", dir, ...keep], { failing: "kill 2" })).code).toBe(137);
      const token = tokenIn(`${path("alice")}.new`);
      expect(tokensOf(dir).at(-1)!.sha256).toBe(await hashToken(token));
      expect(tokenIn(path("alice"))).toBe(old);
      const second = await run(["token", "rotate", "alice", dir, ...keep]);
      expectLines(second, 1);
      expect(second.err).toContain(`${path("alice")}.new is left from a rotation that was cut short. It holds the token ${await idFor(token)} of alice`);
      expect(second.err).toContain(`Move it to ${path("alice")}`);
      rmSync(join(home(), ".config"), { recursive: true });
    }

    // With no file to replace, the new one is in its place from the start.
    const { dir } = await withAlice();
    rmSync(path("alice"));
    expect((await run(["token", "rotate", "alice", dir], { failing: "kill 1" })).code).toBe(137);
    const next = await run(["token", "rotate", "alice", dir]);
    expectLines(next, 1);
    expect(next.err).toContain(`${path("alice")} does not hold the token`);
    expect(next.err).toContain("remove it");
  });

  test("keeps the new token when the list was replaced by a rename that says it failed, and what may be left of it cannot be removed", async () => {
    const { dir } = await withAlice();
    const rotated = await run(["token", "rotate", "alice", dir], { failing: "late 1,rm 1" });
    expect(rotated, rotated.err).toMatchObject({ code: 0, out: `${tokenFile("alice")}\n` });
    expect(tokensOf(dir)[0]!.sha256).toBe(await hashToken(tokenIn(tokenFile("alice"))));
  });

  test("when a file cannot be written, keeps the old token, or says where the new one is", async () => {
    const { dir, old } = await withAlice();
    const before = both(dir);
    // The first modes are those of the old file.
    for (const failing of process.platform === "win32" ? ["torn 1", "write 1", "rename 1", "everyone 1"] : ["write 1", "write 2", "rename 1", "modes 2"]) {
      const refused = await run(["token", "rotate", "alice", dir], { failing });
      expectLines(refused, 1);
      expect(refused.out).toBe("");
      expect(both(dir)).toEqual(before);
      expect(tokenIn(tokenFile("alice"))).toBe(old);
      expect([failing, ...readdirSync(join(home(), ".config", "caravanserai"))]).toEqual([failing, "alice.token"]);
    }
    const left = await run(["token", "rotate", "alice", dir], { failing: "rename 2" });
    expect(left).toMatchObject({ code: 1, out: "" });
    expect(left.err).toContain(`is still in ${tokenFile("alice")}.new (ENOSPC). Move it to ${tokenFile("alice")}`);
    expect(left.err).not.toContain("only in its file");
    expect(tokensOf(dir)[0]!.sha256).toBe(await hashToken(tokenIn(`${tokenFile("alice")}.new`)));
  });
});

describe.skipIf(!built)("token revoke", () => {
  /** A list with three tokens, written by hand. */
  const list = async (dir: string) => {
    const entries = [["alice", "made-up-1"], ["bob", "made-up-2"], ["alice", "made-up-3"]].map(async ([agent, token]) => `  { "agent": "${agent}",\n    "sha256": "${await hashToken(token!)}" }`);
    const text = `[\n${(await Promise.all(entries)).join(",\n\n")}\n]\n`;
    writeFileSync(join(dir, "tokens.json"), text);
    return text;
  };

  test("removes every token of the agent, or the one with the ID, also when board.json is bad", async () => {
    const dir = scratch();
    await run(["init", dir]);
    writeFileSync(join(dir, "board.json"), "{");
    const text = await list(dir);
    const ids = [await idFor("made-up-1"), await idFor("made-up-3")];
    const one = await run(["token", "revoke", "alice", dir, "--id", ids[0]!]);
    expect(one, one.err).toMatchObject({ code: 0, out: "" });
    expect(one.err).toContain(`removed 1 token of alice from ${join(dir, "tokens.json")}: ${ids[0]}\n`);
    // The others stay as they were written.
    expect(readFileSync(join(dir, "tokens.json"), "utf8")).toBe(`[\n${text.slice(text.indexOf('  { "agent": "bob"'))}`);

    await list(dir);
    const all = await run(["token", "revoke", "alice", dir]);
    expect(all, all.err).toMatchObject({ code: 0, out: "" });
    expect(all.err).toContain(ids.join(", "));
    expect(all.err).toContain("editor");
    expect(all.err).toContain(`no server was seen on ${dir}`);
    expect(tokensOf(dir).map(({ agent }) => agent)).toEqual(["bob"]);
  });

  test("fails for an agent without a token, and repeats no name that it does not know", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const text = await list(dir);
    for (const command of ["rotate", "revoke"]) {
      const refused = await run(["token", command, "made-up-value", dir]);
      expectLines(refused, 1);
      expect(refused.err).toContain("that agent has no token in");
      expect(refused.err).not.toContain("made-up-value");
    }
    expect(both(dir)[1]).toBe(text);
  });

  test("beside a running server, waits until that refuses the token and has closed its wake streams", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    await list(dir);
    const server = await serve(dir);
    const alice = await wakeStream(server.origin, board, "alice", "made-up-1");
    const bob = await wakeStream(server.origin, board, "bob", "made-up-2");
    const revoked = await run(["token", "revoke", "alice", dir]);
    expect(revoked, revoked.err).toMatchObject({ code: 0, out: "" });
    expect(revoked.err).toContain("removed 2 tokens of alice");
    expect(revoked.err).toContain("the server has confirmed it: what you removed is refused from now on, and its wake streams are closed");
    expect(await letIn(server.origin, board, "made-up-1")).toBe(false);
    await becomes("the wake stream of alice is closed", () => alice.code() !== undefined);
    expect([alice.code(), bob.code()]).toEqual([4401, undefined]);

    // The second time there is nothing to remove, and it says whether the server is up to date.
    const again = await run(["token", "revoke", "alice", dir]);
    expect(again).toMatchObject({ code: 1, out: "" });
    const said = again.err.trimEnd().split("\n").filter((line) => line !== "caravanserai: waiting for the server to confirm it");
    expect(said, again.err).toHaveLength(2);
    expect(said[0]).toContain("that agent has no token in");
    expect(said[1]).toStartWith("caravanserai: the server has the list as it is now in force");
    expect(bob.code()).toBeUndefined();
    bob.close();

    // A server that was killed holds nothing any more, and the file it left proves nothing.
    await server.end("SIGKILL");
    expect(existsSync(join(dir, "boards", "in-force.json"))).toBe(true);
    const last = await run(["token", "revoke", "bob", dir]);
    expect(last, last.err).toMatchObject({ code: 0 });
    expect(last.err).toContain(`no server was seen on ${dir}`);
    expect(last.err).not.toContain("confirmed it:");
    expect(existsSync(join(dir, "boards", "in-force.json"))).toBe(false);
  });

  test("beside a server that does not confirm it, fails and says what that may still do", async () => {
    const dir = scratch();
    await run(["init", dir]);
    await list(dir);
    await withHost(dir, async () => {
      const revoked = await run(["token", "revoke", "alice", dir]);
      expect(revoked).toMatchObject({ code: 1, out: "" });
      expect(revoked.err).toContain("removed 2 tokens of alice");
      expect(revoked.err).toContain(`a server has ${dir} open, and has not confirmed this within 10 seconds. Until it takes the change, it may still take what you removed.`);
      const again = await run(["token", "revoke", "alice", dir]);
      expect(again).toMatchObject({ code: 1, out: "" });
      expect(again.err).toContain("Until it takes the change, it may take a token that was removed before.");
    });
  });

  test("is confirmed also while the server cannot take board.json", async () => {
    const dir = scratch();
    const { board } = ticket((await run(["init", dir, "--url", URL_GIVEN])).out);
    await list(dir);
    const server = await serve(dir);
    writeFileSync(join(dir, "board.json"), "{");
    await becomes("the log has the mistake", () => server.err().includes("The version before it stays in force, so a row you took out of the file still counts"));
    const revoked = await run(["token", "revoke", "alice", dir]);
    expect(revoked, revoked.err).toMatchObject({ code: 0, out: "" });
    expect(revoked.err).toContain("the server has confirmed it");
    expect([await letIn(server.origin, board, "made-up-1"), await letIn(server.origin, board, "made-up-2")]).toEqual([false, true]);
  });

  // Windows refuses the rename while a program has the file open, and the command then tries again.
  test("leaves what another program writes to the list while the command waits for it", async () => {
    const dir = scratch();
    await run(["init", dir]);
    await list(dir);
    const refused = await run(["token", "revoke", "alice", dir], { failing: "busy 1" });
    expectLines(refused, 1);
    expect(refused.err).toContain(process.platform === "win32" ? "changed while this ran, so it is left as it is" : "cannot be replaced (EPERM)");
    expect(both(dir)[1]).toBe("mine");
    expect(readdirSync(dir).sort()).toEqual(["board.json", "boards", "server.json", "tokens.json"]);
  });

  test("when it is killed or cannot write, has changed nothing, and can be run again", async () => {
    const dir = scratch();
    await run(["init", dir]);
    const text = await list(dir);
    expect((await run(["token", "revoke", "alice", dir], { failing: "kill 1" })).code).toBe(137);
    expect(both(dir)[1]).toBe(text);
    for (const failing of ["write 1", "rename 1"]) {
      const refused = await run(["token", "revoke", "alice", dir], { failing });
      expectLines(refused, 1);
      expect(refused.err).toContain("is left as it is");
      expect(both(dir)[1]).toBe(text);
    }
    expect(await run(["token", "revoke", "alice", dir])).toMatchObject({ code: 0 });
    expect(tokensOf(dir)).toHaveLength(1);
  });
});

describe("the command line", () => {
  test("has help for the command and for each subcommand, on stdout", async () => {
    const all = await run(["--help"]);
    expect(all).toMatchObject({ code: 0, err: "" });
    for (const { name, takes } of COMMANDS) {
      expect(all.out).toContain(`${name} ${takes}`);
      const one = await run([...name.split(" "), "--help"]);
      expect(one).toMatchObject({ code: 0, err: "" });
      expect(one.out).toContain(`caravanserai ${name} ${takes}`);
    }
    const agent = await run(["agent", "--help"]);
    expect(agent).toMatchObject({ code: 0, err: "" });
    expect(agent.out).toContain("agent add");
    expect(agent.out).toContain("agent list");
    expect(agent.out).not.toContain("ticket");
  });

  test("refuses what it does not know with exit code 2, and repeats no value it was given", async () => {
    const dir = scratch();
    for (const args of [
      [],
      ["agent"],
      ["agent", "made-up-value"],
      ["agent", "add"],
      ["agent", "add", ""],
      ["agent", "add", "."],
      ["agent", "add", "../team-board"],
      ["agent", "add", "@made-up-value"],
      ["agent", "add", "carol", dir, "made-up-value"],
      ["agent", "add", "carol", dir, "--cards", "made-up-value"],
      ["agent", "add", "carol", dir, "--assign-from", "alice,*"],
      ["agent", "add", "carol", dir, "--assign-to", "@board"],
      ["agent", "add", "carol", dir, "--board", "made-up-value"],
      ["agent", "add", "carol", dir, "--expires-in", "made-up-value"],
      ["agent", "add", "carol", dir, "--client", "made-up-value"],
      ["agent", "list", dir, "made-up-value"],
      ["token"],
      ["token", "made-up-value"],
      ["token", "rotate"],
      ["token", "rotate", "alice", dir, "--id", "made-up-value"],
      ["token", "rotate", "alice", dir, "--keep-old", "0"],
      ["token", "rotate", "alice", dir, "--expires-in", "made-up-value"],
      ["token", "revoke"],
      ["token", "revoke", "alice", dir, "--id", "made-up-value"],
      ["token", "revoke", "alice", dir, "--id=ABCDEF01"],
      ["init", dir, "--tokn=made-up-value"],
      ["init", dir, "--url"],
      ["init", dir, "--url", "https://a.example", "--url", "https://b.example"],
      ["ticket", dir, "made-up-value"],
      ["ticket", dir, "--port", "1"],
      ["serve", dir, "--port", "made-up-value"],
      ["serve", dir, "--port", "65536"],
      ["serve", dir, "--host", ""],
    ]) {
      const refused = await run(args);
      expect([args, refused.code, refused.out]).toEqual([args, 2, ""]);
      expect(refused.err).toStartWith("caravanserai: ");
      expect(refused.err).not.toContain("made-up-value");
      // A command that works in a clone, where no `caravanserai` is on the PATH.
      const command = COMMANDS.find(({ name }) => args.join(" ").startsWith(name));
      expect(refused.err).toEndWith(`run: ${PROGRAM}${command ? ` ${command.name}` : ""} --help\n`);
      expect(PROGRAM).toStartWith("bun ");
    }
    // A token of this command is an agent ID too, and would be printed and kept as one.
    const token = `cvsr_${"made-up-value-".repeat(4).slice(0, 43)}`;
    for (const args of [["agent", "add", token], ["agent", "add", token, dir], ["token", "rotate", token, dir], ["token", "revoke", token, dir], ["agent", "add", "carol", dir, "--assign-from", `alice,${token}`], ["agent", "add", "carol", dir, "--assign-to", token]]) {
      const refused = await run(args);
      expect([args, refused.code, refused.out]).toEqual([args, 2, ""]);
      expect(refused.err).toContain(args[2] === token ? "the first argument is a token, not an agent ID" : "must be agent IDs with commas between");
      expect(refused.err).not.toContain(token);
    }
    // A failure repeats no value either: someone may give a token where a directory goes.
    for (const words of [["agent", "add"], ["token", "rotate"], ["token", "revoke"]]) {
      const nowhere = await run([...words, "carol", "made-up-value"], { cwd: dir });
      expectLines(nowhere, 1);
      expect(nowhere.err).not.toContain("made-up-value");
    }
    expect(readdirSync(dir)).toEqual([]);
  });
});
