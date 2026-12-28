// The command as a user runs it: a child process, a real directory and a
// real port. Needs the release wasm build.

import { BoardHost } from "@caravanserai/core/host";
import { MAX_BODY_BYTES } from "@caravanserai/core/mcp";
import { wasmUrl } from "@caravanserai/core/wasm";
import { hashToken, standalonePolicy } from "@caravanserai/standalone";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STARTER_POLICY } from "../src/commands/init";
import { editing } from "../src/edit";
import { PROGRAM } from "../src/output";
import { setupPaths } from "../src/setup";
import { built, cleanUp, type Result, run, scratch, serve, shown } from "./run";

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

/** Every file in the boards directory of a setup, with what is in it. */
const filesIn = (dir: string) => Object.fromEntries(readdirSync(join(dir, "boards")).map((name) => [name, readFileSync(join(dir, "boards", name)).toString("base64")]));

/** Expect a failure told in `lines` lines, each of them the command's own, with no stack trace. */
function expectLines(refused: Result, lines: number) {
  expect(refused.code).toBe(1);
  const said = refused.err.trimEnd().split("\n");
  expect(said, refused.err).toHaveLength(lines);
  for (const line of said) expect(line).toStartWith("caravanserai: ");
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
    expect(again).toEqual(["init", dir, "--url", URL_GIVEN]);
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
    const shell = process.platform === "win32" ? ["powershell", "-NoProfile", "-NonInteractive", "-Command"] : ["sh", "-c"];
    const child = Bun.spawn([...shell, printed], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(ticket(out.replaceAll("\r", "")).home, err).toStartWith(URL_GIVEN);
    expect((await run(["ticket", dir])).out).toBe(out.replaceAll("\r", ""));
  });

  test("prints commands that work as they are, also for a path with a space", async () => {
    const root = scratch();
    const dir = join(root, "my team's board");
    const nowhere = shown((await run(["serve", dir])).err.replace("with:", "run:"));
    expect(nowhere).toEqual(["init", dir]);
    const made = await run(nowhere);
    expect(made).toMatchObject({ code: 0 });
    const [finish, next] = made.err.split("\n").filter((line) => line.includes("run:")).map(shown);
    expect(finish).toEqual(["init", dir, "--url", "https://<host>"]);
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

describe("the command line", () => {
  test("has help for the command and for each subcommand, on stdout", async () => {
    const all = await run(["--help"]);
    expect(all).toMatchObject({ code: 0, err: "" });
    for (const name of ["init", "serve", "ticket"]) {
      expect(all.out).toContain(name);
      const one = await run([name, "--help"]);
      expect(one).toMatchObject({ code: 0, err: "" });
      expect(one.out).toContain(`caravanserai ${name} [dir]`);
    }
  });

  test("refuses what it does not know with exit code 2, and repeats no value it was given", async () => {
    const dir = scratch();
    for (const args of [
      [],
      ["agent"],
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
      const command = args.length > 0 && args[0] !== "agent" ? ` ${args[0]}` : "";
      expect(refused.err).toEndWith(`run: ${PROGRAM}${command} --help\n`);
      expect(PROGRAM).toStartWith("bun ");
    }
    expect(readdirSync(dir)).toEqual([]);
  });
});
