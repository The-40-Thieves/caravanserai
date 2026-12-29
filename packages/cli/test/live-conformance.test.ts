// The live run of the conformance package against a server that was set up
// with this command. It runs the commands that the README of that package
// shows, one after another. Needs the release wasm build.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS, POLICY, README } from "../../conformance/test/live/readme";
import { built, cleanUp, home, run, scratch, serve, type Serving } from "./run";

const LIVE = join(import.meta.dir, "../../conformance/src/main.ts");
const ROLES = ["lead", "worker", "reviewer", "outsider"] as const;

// It starts the command seven times, and a run that waits for real leases.
setDefaultTimeout(240_000);
afterEach(cleanUp);

describe.skipIf(!built)("the live conformance run", () => {
  test("the README setup gives a clean run", async () => {
    // The commands are for the root of a clone, and put the board and the tokens beside it.
    const beside = scratch();
    const clone = join(beside, "clone");
    mkdirSync(clone);
    const CLI = "bun packages/cli/src/main.ts ";
    const TEST = "bun packages/conformance/src/main.ts ";
    let server: Serving | undefined;
    let board = "";
    let ticket = "";
    let live: string[] | undefined;
    for (const command of COMMANDS) {
      // The wasm build is there, or this test is skipped.
      if (command.startsWith("cargo build ")) continue;
      if (command.startsWith("mkdir ")) {
        mkdirSync(join(clone, command.slice(6)));
      } else if (command.startsWith(TEST)) {
        live = command.slice(TEST.length).replaceAll("<board ID>", board).replace('"<ticket>"', ticket).split(" ");
      } else {
        expect(command).toStartWith(CLI);
        const args = command.slice(CLI.length).split(" ");
        if (args[0] === "serve") {
          // The policy goes in place before this. The port may be taken here, so it is any free one.
          expect(args.slice(2)).toEqual(["--port", "8787"]);
          writeFileSync(join(clone, args[1]!, "board.json"), POLICY);
          server = await serve(join(clone, args[1]!));
          continue;
        }
        const { code, out, err } = await run(args, { cwd: clone });
        expect([command, code, err]).toEqual([command, 0, expect.any(String)]);
        if (args[0] === "ticket") {
          ticket = out.trim();
          board = /^caravanserai:1\/(.*?)\?/.exec(ticket)![1]!;
        }
      }
    }
    if (server === undefined || live === undefined) throw new Error("the README does not serve the board, or does not test it");
    const { origin } = server;
    const target = live.map((arg) => arg.replace("http://127.0.0.1:8787", origin));
    const tokens = join(beside, "cv-tokens");

    const secrets = ROLES.map((role) => readFileSync(join(tokens, `${role}.token`), "utf8").trim());
    expect(new Set(secrets).size).toBe(4);
    const child = Bun.spawn([process.execPath, LIVE, ...target], {
      cwd: clone,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home(), USERPROFILE: home() },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect([code, out.split("\n", 1)[0], err]).toEqual([0, "12 passed, 0 failed, 15 not checked of 27", expect.any(String)]);
    // The README says so too.
    expect(README).toContain("ends with 12 items passed, none failed and 15 not checked");
    expect(out).toContain("\npassed        2  ");
    for (const secret of secrets) for (const form of [secret, btoa(secret)]) expect(out + err).not.toContain(form);
    // Nothing that the run sent is a fault of the server.
    expect((await server.end()).err).not.toMatch(/error/i);
  });
});
