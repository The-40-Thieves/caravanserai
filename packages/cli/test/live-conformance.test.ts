// The live run of the conformance package against a server that was set up
// with this command, as the README of that package says. Needs the release
// wasm build.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Report } from "../../conformance/src/live/report";
import { liveEdges } from "../../conformance/src/live/setup";
import { again, FOUR_TOKENS, outcome } from "../../conformance/test/live/expected";
import { built, cleanUp, home, run, scratch, serve } from "./run";

const LIVE = join(import.meta.dir, "../../conformance/src/main.ts");
const ROLES = ["lead", "worker", "reviewer", "outsider"] as const;

// It starts the command seven times, and two runs of about 15 s each.
setDefaultTimeout(240_000);
afterEach(cleanUp);

describe.skipIf(!built)("the live conformance run", () => {
  test("the README setup gives a clean run, twice", async () => {
    const dir = join(scratch(), "cv-test");
    const tokens = join(scratch(), "cv-tokens");
    mkdirSync(tokens);
    const ok = async (...args: string[]) => {
      const { code, out, err } = await run(args);
      expect([code, err]).toEqual([0, expect.any(String)]);
      return out;
    };
    await ok("init", dir, "--url", "https://board.example");
    for (const role of ROLES) await ok("agent", "add", `cv-${role}`, dir, "--cards", "none", "--token-file", join(tokens, `${role}.token`));
    writeFileSync(join(dir, "board.json"), JSON.stringify({ edges: liveEdges({ lead: "cv-lead", worker: "cv-worker", reviewer: "cv-reviewer" }) }));
    const server = await serve(dir);
    const ticket = (await ok("ticket", dir)).trim();
    const board = ticket.slice("caravanserai:1/".length, ticket.indexOf("?"));

    const secrets = ROLES.map((role) => readFileSync(join(tokens, `${role}.token`), "utf8").trim());
    expect(new Set(secrets).size).toBe(4);
    for (const expected of [FOUR_TOKENS, again(FOUR_TOKENS)]) {
      const child = Bun.spawn([process.execPath, LIVE, "--url", `${server.origin}/boards/${board}/mcp`, "--test-board", board, "--ticket", ticket, "--tokens", tokens, "--json"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: home(), USERPROFILE: home() },
      });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const report = JSON.parse(out) as Report;
      expect(report.run.ended).toBeNull();
      expect(outcome(report)).toEqual(expected);
      expect(report.counts).toEqual({ passed: 12, failed: 0, not_checked: 15 });
      expect(report.written.cards_left_open).toBe(0);
      expect(code).toBe(0);
      for (const secret of secrets) for (const form of [secret, btoa(secret)]) expect(out + err).not.toContain(form);
    }
    // Nothing that the run sent is a fault of the server.
    expect((await server.end()).err).not.toMatch(/error/i);
  });
});
