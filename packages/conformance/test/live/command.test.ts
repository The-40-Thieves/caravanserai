// The live run as a command (src/live/command.ts, src/main.ts): what it
// prints where, its exit codes, and what a hostile server cannot make it
// print or do.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELP } from "../../src/live/args";
import { main } from "../../src/live/command";
import type { CheckId } from "../../src/live/items";
import { edits, letsIn, refuses } from "./faults";
import { built, type Fault, type LiveHome, liveHome, TOKENS } from "./home";

// The usual 5 s are too few on a busy machine.
setDefaultTimeout(60_000);

const ends: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});
async function start(fault?: Partial<Fault>): Promise<LiveHome> {
  const home = await liveHome(fault);
  ends.push(() => home.close());
  return home;
}

const ENV = {
  CARAVANSERAI_LEAD_TOKEN: TOKENS.lead,
  CARAVANSERAI_WORKER_TOKEN: TOKENS.worker,
  CARAVANSERAI_REVIEWER_TOKEN: TOKENS.reviewer,
  CARAVANSERAI_OUTSIDER_TOKEN: TOKENS.outsider,
};
const argsFor = (home: LiveHome) => ["--url", home.url.href, "--test-board", home.board, "--ticket", home.ticket];

/** Run the command, by default with one check: a whole run waits for real leases. */
async function command(argv: string[], env: Record<string, string | undefined> = ENV, only: readonly CheckId[] | undefined = ["2.no-edge"]) {
  let out = "";
  let err = "";
  const code = await main(argv, env, { only, out: (t) => void (out += t), err: (t) => void (err += t) });
  return { code, out, err };
}

test("help goes to stdout, and an error of the command line to stderr", async () => {
  expect(await command(["--help"], {})).toEqual({ code: 0, out: `${HELP}\n`, err: "" });
  const none = await command([]);
  expect(none).toMatchObject({ code: 2, out: "" });
  expect(none.err).toMatch(/^caravanserai-conformance: --url is missing\. .*--help\n$/);
});

test("a token that is missing ends it before any request", async () => {
  const board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
  const argv = ["--url", "https://board.invalid/mcp", "--test-board", board, "--key", `ed25519:WGZm${"ZmZm".repeat(9)}ZmY`];
  const result = await command(argv, { ...ENV, CARAVANSERAI_WORKER_TOKEN: undefined });
  expect(result).toMatchObject({ code: 2, out: "" });
  expect(result.err).toStartWith("caravanserai-conformance: CARAVANSERAI_WORKER_TOKEN is not set.");
});

describe.skipIf(!built)("the command against a home", () => {
  test("the JSON report, also when a guard stops the run", async () => {
    const good = await start();
    const { code, out, err } = await command([...argsFor(good), "--json"]);
    // Not every check was made.
    expect(code).toBe(2);
    expect(err).toStartWith(`This writes about 350 receipts to board ${good.board} at ${good.url.host}, for good: `);
    expect(err).toContain("\nItem 2: ");
    expect(err).toMatch(/\ncaravanserai-conformance: exit code 2: \d+ checks did not get their answer: 1\.forged-sender, .* and more\n$/);
    expect(JSON.parse(out)).toMatchObject({ v: 1, target: { url: good.url.href, board: good.board }, run: { complete: true, ended: null } });

    const home = await start({ edges: (rows) => rows.slice(1) });
    const stopped = await command([...argsFor(home), "--json"]);
    expect(stopped.code).toBe(2);
    const report = JSON.parse(stopped.out);
    expect(report.items).toHaveLength(27);
    expect(report.counts).toEqual({ passed: 0, failed: 0, not_checked: 27 });
    expect(report.run).toMatchObject({ id: null, complete: false, ended: expect.stringMatching(/^whoami does not list the edges/) });
    // Without --json there is no table of nothing, but the reason.
    const text = await command(argsFor(home));
    expect(text).toMatchObject({ code: 2, out: "" });
    expect(text.err).toContain("\nmissing: cv-lead send:message cv-worker\ncaravanserai-conformance: stopped: whoami does not list the edges");
  });

  test("a token in an answer is not printed", async () => {
    const echo = `you sent ${TOKENS.outsider} and ${btoa(TOKENS.lead)}`;
    const { answer } = refuses(({ by, tool }) => by === "worker" && tool === "ack", "bad_request");
    const home = await start({
      answer: (real, call, answered) =>
        call.by === "outsider" && call.tool === "send" ? { error: true, out: { error: "wrong_board", message: echo, details: { retry: "changed" } } } : answer!(real, call, answered),
    });
    for (const more of [[], ["--json"]]) {
      const { code, out, err } = await command([...argsFor(home), ...more]);
      expect(code).toBe(1);
      expect(out).toContain("you sent [token] and [token]");
      for (const token of Object.values(TOKENS)) for (const form of [token, btoa(token)]) expect(out + err).not.toContain(form);
    }
    // Nor in what goes to stderr when it stops.
    const edge = await start(edits(({ tool, by }) => tool === "whoami" && by === "lead", (out) => out.edges.push({ action: `x ${TOKENS.lead}`, resource: "y" })));
    const { err } = await command(argsFor(edge));
    expect(err).toContain("extra: cv-lead x [token] y");
    expect(err).not.toContain(TOKENS.lead);
  });

  test("server text cannot write to the terminal or start a line", async () => {
    const evil = "\u001b[2J\u001b]0;title\u0007\nFAILED 1  gone\r\u202e";
    const home = await start({
      answer: (real, { by, tool }) => {
        if (tool === "whoami" && by === "reviewer") return { ...real, out: { ...real.out, edges: [...real.out.edges, { action: evil, resource: evil }] } };
        return by === "outsider" && tool === "send" ? { error: true, out: { error: "wrong_board", message: evil, details: { retry: "changed" } } } : real;
      },
    });
    const stopped = await command(argsFor(home));
    expect(stopped.err).toContain("extra: cv-reviewer \\u{1b}[2J");
    for (const more of [[], ["--json"]]) {
      const { code, out, err } = await command([...argsFor(home), "--policy-is-set", ...more]);
      expect(code).toBe(1);
      expect(out).toContain("u{1b}[2J");
      for (const text of [out, err, stopped.err]) {
        expect(text).not.toMatch(/[^\P{Cc}\n]|\p{Cf}/u);
        expect(text).not.toMatch(/^FAILED 1  gone/m);
      }
    }
  });

  test("a very long list of wrong rows is cut", async () => {
    const home = await start(edits(({ tool, by }) => tool === "whoami" && by === "lead", (out) => out.edges.push(...Array.from({ length: 80 }, (_, i) => ({ action: `x${i}`, resource: "y" })))));
    const { err } = await command(argsFor(home));
    expect(err.match(/^extra: /gm)).toHaveLength(50);
    expect(err).toContain("\nand 30 more\n");
  });

  test("an address in an answer gets no request", async () => {
    let asked = 0;
    const trap = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (asked++, new Response("{}")) });
    ends.push(() => trap.stop(true));
    const there = `http://127.0.0.1:${trap.port}/boards/x`;
    const moved = await start({ answer: (real, { by, tool }) => (by === "outsider" && tool === "send" ? { error: true, out: { error: "moved", message: "gone", details: { home: there, retry: "no" } } } : real) });
    expect((await command(argsFor(moved))).code).toBe(1);
    const denied = await start({
      http: () => Response.json({ error: "unauthenticated", message: "no" }, { status: 401, headers: { "WWW-Authenticate": `Bearer resource_metadata="${there}/.well-known/oauth-protected-resource"` } }),
    });
    const { code, err } = await command(argsFor(denied));
    expect(code).toBe(2);
    expect(err).toContain("the token of the lead was refused (HTTP 401)");
    expect(asked).toBe(0);
  });

  test("a server that goes away", async () => {
    const home = await start({
      request(call) {
        if (call.by === "outsider" && call.tool === "send") void home.close();
        return call;
      },
    });
    ends.pop();
    const { code, out } = await command([...argsFor(home), "--json"]);
    expect(code).toBe(2);
    const report = JSON.parse(out);
    expect(report.counts.failed).toBe(0);
    expect(report.items[1].checks[0]).toMatchObject({ kind: "not_reached", reason: expect.stringMatching(/^the server (cannot|could not) be reached|^the connection was lost/) });
    // And one that was never there.
    const never = await command(argsFor(home));
    expect(never).toMatchObject({ code: 2, out: "" });
    expect(never.err).toMatch(/stopped: the server (cannot|could not) be reached/);
  });

  test("the program cancels its cards when nobody reads its output any more", async () => {
    let gone = false;
    const { promise, resolve } = Promise.withResolvers<void>();
    const home = await start({
      async answer(real, { by, tool }) {
        // It has written its first lines by now, and says more with each item.
        if (by === "lead" && tool === "send" && !gone) {
          gone = true;
          child.stderr!.destroy();
          await Bun.sleep(100);
          resolve();
        }
        return real;
      },
    });
    const child = spawn(process.execPath, [join(import.meta.dir, "../../src/main.ts"), ...argsFor(home), "--json"], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...ENV } });
    const code = new Promise((resolve) => child.on("exit", resolve));
    await promise;
    expect(await code).toBe(2);
    const { cards } = (await (await home.as("lead")).call("list_cards", { board: home.board })).out;
    expect(cards.length).toBeLessThan(20);
    expect(cards.every(({ state }: { state: string }) => ["rejected", "canceled"].includes(state))).toBe(true);
  });

  test("and exits 2 then, also when a check has failed", async () => {
    // The server takes a request without a token. The command writes its next line after item 1.
    const { http } = letsIn((token) => token === undefined, "lead");
    const home = await start({
      http(req) {
        const taken = http!(req);
        if (taken) child.stderr!.destroy();
        return taken;
      },
    });
    const child = spawn(process.execPath, [join(import.meta.dir, "../../src/main.ts"), ...argsFor(home), "--json"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...ENV } });
    let out = "";
    child.stdout!.on("data", (text) => (out += text));
    expect(await new Promise((resolve) => child.on("close", resolve))).toBe(2);
    expect(JSON.parse(out).counts.failed).toBe(1);
  });

  test("the program itself, with token files", async () => {
    // The policy is not that of the test, which ends the run before its first write.
    const home = await start({ edges: (rows) => rows.slice(1) });
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-tokens-"));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const role of ["lead", "worker", "reviewer", "outsider"] as const) writeFileSync(join(dir, `${role}.token`), `${TOKENS[role]}\n`, { mode: 0o600 });
    // A variable that is set beside the files is not read.
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/main.ts"), ...argsFor(home), "--tokens", dir, "--json"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, CARAVANSERAI_LEAD_TOKEN: "wrong" } });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect([code, JSON.parse(out).run.ended]).toEqual([2, expect.stringMatching(/^whoami does not list the edges/)]);
    expect(err).toContain("missing: cv-lead send:message cv-worker");
    for (const token of Object.values(TOKENS)) expect(out + err).not.toContain(token);
  });
});
