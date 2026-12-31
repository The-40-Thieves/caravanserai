// The Rust machine daemon (crates/daemon) end to end against a real Bun
// host: MCP over rmcp, the home route and the partyline wake stream on one
// Bun.serve, with the standalone token list and policy. The ticket names an
// https home; the daemon config's `dial` points it at this loopback server.
//
// Needs the release wasm build and the daemon binary
// (`cargo build -p caravanserai-daemon`). Without the binary the tests are
// skipped, unless CARAVANSERAI_DAEMON_E2E=1, which makes a missing binary
// fail.

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createSealKey } from "@caravanserai/core/seal";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeHandler } from "@caravanserai/core/home";
import { BoardHost } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { wakeHandler } from "@caravanserai/core/wake";
import { authenticate, hashToken, loadConfig, staticTokens, standalonePolicy } from "../src";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const wasmPresent = existsSync(WASM);
if (!wasmPresent && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

const exe = process.platform === "win32" ? ".exe" : "";
const BINARY = new URL(`../../../target/debug/caravanserai-daemon${exe}`, import.meta.url);
const required = process.env.CARAVANSERAI_DAEMON_E2E === "1";
const binaryPresent = existsSync(BINARY);
if (!binaryPresent) {
  if (required) throw new Error(`CARAVANSERAI_DAEMON_E2E=1 but the daemon binary is missing at ${BINARY.pathname}`);
  console.warn(`skipping the daemon end-to-end tests: no binary at ${BINARY.pathname} (cargo build -p caravanserai-daemon)`);
}

const POLICY = JSON.stringify({
  edges: [
    { subject: "alice", action: "send:message", resource: "bob" },
    { subject: "alice", action: "send:card.create", resource: "@board" },
    { subject: "bob", action: "send:card.claim", resource: "@board" },
    { subject: "bob", action: "send:card.heartbeat", resource: "@board" },
    { subject: "bob", action: "send:card.transition", resource: "@board" },
  ],
});

/** A running daemon process with its output collected line by line. */
interface Proc {
  out: string[];
  err: string[];
  proc: ReturnType<typeof Bun.spawn>;
  exited: Promise<number>;
}

function collect(stream: ReadableStream<Uint8Array>, into: string[]): Promise<void> {
  return (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        into.push(buffer.slice(0, nl).replace(/\r$/, ""));
        buffer = buffer.slice(nl + 1);
      }
    }
    if (buffer) into.push(buffer);
  })();
}

async function until(check: () => boolean, what: string, proc?: Proc, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) {
      const logs = proc ? `\nstdout:\n${proc.out.join("\n")}\nstderr:\n${proc.err.join("\n")}` : "";
      throw new Error(`timed out waiting for ${what}${logs}`);
    }
    await Bun.sleep(20);
  }
}

describe.skipIf(!wasmPresent || !binaryPresent)("the daemon against a Bun host", () => {
  let dir: string;
  let host: BoardHost;
  let server: ReturnType<typeof Bun.serve>;
  let board: string;
  let configPath: string;
  const running: Proc[] = [];

  function spawn(args: string[], opts: { cwd?: string; stdin?: string } = {}): Proc {
    const proc = Bun.spawn([BINARY.pathname.replace(/^\/([A-Za-z]:)/, "$1"), ...args], {
      cwd: opts.cwd ?? dir,
      stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, RUST_LOG: "caravanserai_daemon=debug", NO_COLOR: "1" },
    });
    const p: Proc = { out: [], err: [], proc, exited: Promise.resolve(0) };
    const reading = Promise.all([collect(proc.stdout as ReadableStream<Uint8Array>, p.out), collect(proc.stderr as ReadableStream<Uint8Array>, p.err)]);
    p.exited = reading.then(() => proc.exited);
    running.push(p);
    return p;
  }

  async function stop(p: Proc): Promise<void> {
    p.proc.kill();
    await p.exited;
  }

  /** Run a one-shot command and return its stdout lines. */
  async function cli(args: string[]): Promise<string[]> {
    const p = spawn([...args, "--config", configPath]);
    const code = await p.exited;
    if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}: ${p.err.join("\n")}`);
    return p.out.filter((l) => l.trim() !== "");
  }

  const dispatched = (p: Proc) =>
    p.out.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { agent: string; dseq: number; kind: string; message_id: string });

  const message = (id: string) => ({ v: 1, board, message_id: id, recipient: "bob", kind: "message", payload: {} });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-daemon-e2e-"));
    const hostDir = join(dir, "host");
    host = await BoardHost.start({
      dir: hostDir,
      wasm: readFileSync(WASM),
      policy: () => standalonePolicy(loadConfig(POLICY)),
      onError: () => {},
      locator: (b) => `https://a.example/boards/${b}`,
    });
    const created = await host.create();
    board = created.board;
    const tokens = staticTokens([
      { agent: "alice", sha256: await hashToken("secret-alice") },
      { agent: "bob", sha256: await hashToken("secret-bob") },
    ]);
    const check = authenticate(tokens);
    const wake = wakeHandler({ host, authenticate: (token) => check(token), onError: () => {} });
    const home = homeHandler(host);
    const mcp = mcpHandler({ host, authenticate: check, onError: () => {} });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      websocket: wake.websocket,
      async fetch(req, srv) {
        const r = await wake.fetch(req, srv);
        if (r !== undefined) return r ?? undefined;
        const h = await home(req);
        if (h !== undefined) return h;
        // The daemon posts to `{home}/mcp`; the Bun handler reads the board
        // from the call itself, so any `/boards/{board}/mcp` path reaches it.
        if (/^\/boards\/[0-9A-HJKMNP-TV-Z]{26}\/mcp$/.test(new URL(req.url).pathname)) return mcp(req);
        return new Response("Not Found", { status: 404 });
      },
    });

    writeFileSync(join(dir, "bob.token"), "secret-bob\n", { mode: 0o600 });
    configPath = join(dir, "daemon.toml");
    const ticket = `caravanserai:1/${board}?key=${created.key}&home=https://a.example/boards/${board}`;
    writeFileSync(
      configPath,
      [
        `state = "daemon.sqlite"`,
        `[[boards]]`,
        `ticket = "${ticket}"`,
        `dial = "http://127.0.0.1:${server.port}"`,
        `[[boards.agents]]`,
        `id = "bob"`,
        `token_file = "bob.token"`,
        ``,
      ].join("\n"),
    );
  });

  afterAll(async () => {
    for (const p of running) p.proc.kill();
    await Promise.all(running.map((p) => p.exited.catch(() => {})));
    server?.stop(true);
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("run dispatches deliveries live, once, across a restart; claim records a pickup", async () => {
    const first = spawn(["run", "--config", configPath]);
    await until(() => first.err.some((l) => l.includes("wake stream open")), "the wake stream to open", first);

    // (a) alice sends; bob's daemon is woken, reads the inbox over MCP and dispatches it.
    expect(await host.send("alice", message("m1"))).toMatchObject({ ok: expect.anything() });
    await until(() => dispatched(first).length === 1, "the first dispatch", first);
    expect(dispatched(first)[0]).toMatchObject({ agent: "bob", kind: "message", message_id: "m1", dseq: 1 });

    // (b) a second message while it runs: the live wake stream.
    await host.send("alice", message("m2"));
    await until(() => dispatched(first).length === 2, "the second dispatch", first);
    expect(dispatched(first)[1]).toMatchObject({ message_id: "m2", dseq: 2 });
    await stop(first);

    // (c) a restart dispatches nothing already dispatched (nothing is acked,
    // so the inbox still holds m1 and m2), then picks up a new message.
    const second = spawn(["run", "--config", configPath]);
    await until(() => second.err.some((l) => l.includes("nothing new in the inbox")), "the startup sync", second);
    expect(dispatched(second)).toEqual([]);
    await host.send("alice", message("m3"));
    await until(() => dispatched(second).length === 1, "the dispatch after restart", second);
    expect(dispatched(second)[0]).toMatchObject({ message_id: "m3", dseq: 3 });

    // (d) claim a ready card through the CLI, then list the pickup.
    const created = await host.send("alice", { v: 1, board, message_id: "c1", recipient: "@board", kind: "card.create", card: { id: "THE-1" }, payload: { title: "build" } });
    expect(created).toMatchObject({ ok: expect.anything() });
    // A 60 s lease: long enough for a slow machine to come to the pre-push
    // check below, which waits at most 6 s for the heartbeat rate limit (a
    // tenth of the lease).
    const receipt = await cli(["claim", "--board", board, "--agent", "bob", "--card", "THE-1", "--generation", "1", "--session", "sess-1", "--lease-ms", "60000"]);
    expect(receipt).toHaveLength(1);
    const r = JSON.parse(receipt[0]!) as { board: string; card: { id: string; lease_epoch: number }; seq: number };
    expect(r).toMatchObject({ board, card: { id: "THE-1", lease_epoch: 1 } });
    const pickups = (await cli(["pickups", "--session", "sess-1"])).map((l) => JSON.parse(l));
    expect(pickups).toEqual([
      { board, card: "THE-1", agent: "bob", session: "sess-1", lease_epoch: 1, seq: r.seq, claimed_at: expect.any(Number), released_at: null },
    ]);
    expect((await cli(["pickups", "--board", board, "--card", "THE-1"])).length).toBe(1);

    // (d2) the pre-push guard: a repo whose branch is tied to THE-1 may push
    // while bob holds the lease, and not once bob has released it.
    const repo = join(dir, "repo");
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    };
    mkdirSync(repo);
    git("init", "-q");
    git("config", "branch.feat.caravanserai-card", "THE-1");
    git("config", "caravanserai.board", board);
    const sha = "1".repeat(40);
    const pushing = `refs/heads/feat ${sha} refs/heads/feat ${"0".repeat(40)}\n`;
    const prePush = (stdin: string, extra: string[] = []) =>
      spawn(["pre-push", "--config", configPath, ...extra, "origin", "https://git.example/repo"], { cwd: repo, stdin });
    const held = prePush(pushing);
    const heldCode = await held.exited;
    if (heldCode !== 0) throw new Error(`pre-push exited ${heldCode}:\n${held.err.join("\n")}`);
    expect(held.err.join("\n")).toContain("is held at lease epoch 1");
    // A branch with no card passes, unless every branch must have one.
    const other = `refs/heads/other ${sha} refs/heads/other ${"0".repeat(40)}\n`;
    expect(await prePush(other).exited).toBe(0);
    const strict = prePush(other, ["--require-card"]);
    expect(await strict.exited).not.toBe(0);
    expect(strict.err.join("\n")).toContain("branch other is not tied to a card");

    // bob releases the card, so its lease is no longer held.
    const released = await host.send("bob", {
      v: 1, board, message_id: "rel-1", recipient: "@board", kind: "card.transition",
      card: { id: "THE-1", generation: 2, lease_epoch: 1 }, payload: { to: "submitted" },
    });
    expect(released).toMatchObject({ ok: expect.anything() });
    const lost = prePush(pushing);
    expect(await lost.exited).not.toBe(0);
    expect(lost.err.join("\n")).toContain("is no longer held");

    // (e) the board moves away: the old home closes the wake socket with
    // 4403 and serves a record naming the new home. The daemon learns it
    // and follows; the new home (an unresolvable name) cannot be reached,
    // so the daemon keeps retrying without crashing.
    await host.move(board, `https://b.invalid/boards/${board}`, (await createSealKey()).publicKey);
    await until(() => second.err.some((l) => l.includes("the board moved; following it")), "the daemon to follow the move", second);
    expect(second.err.some((l) => l.includes("b.invalid"))).toBe(true);
    await Bun.sleep(300);
    expect(second.proc.exitCode).toBeNull();
    await stop(second);

    // A claim from a daemon state that has not heard of the move: the old
    // home answers MCP with HTTP 409 `moved`, the CLI recognizes it, learns
    // the new home from the old home's record, and fails only because the
    // new home cannot be reached.
    const fresh = join(dir, "fresh.toml");
    writeFileSync(fresh, readFileSync(configPath, "utf8").replace(`state = "daemon.sqlite"`, `state = "fresh.sqlite"`));
    const late = spawn(["claim", "--config", fresh, "--board", board, "--agent", "bob", "--card", "THE-1", "--generation", "2", "--session", "sess-2"]);
    expect(await late.exited).not.toBe(0);
    // Not read-only: the daemon removed the WAL files when it closed the
    // store, and the SQLite of macOS does not make them again for a reader.
    const db = new Database(join(dir, "fresh.sqlite"), { readwrite: true });
    try {
      expect(db.query("SELECT home FROM homes WHERE board = ?").get(board)).toEqual({ home: `https://b.invalid/boards/${board}` });
    } finally {
      db.close();
    }
  }, 180_000);
});
