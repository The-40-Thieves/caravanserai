// The example end to end, in local workerd: the commands that its README
// shows, its own wrangler.jsonc under `wrangler dev` with test values in
// `vars`, and a whole conformance run. Needs the release wasm build and Node.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { built, cleanUp, home, run, scratch } from "../../../packages/cli/test/run";
import type { Report } from "../../../packages/conformance/src/live/report";
import { liveEdges } from "../../../packages/conformance/src/live/setup";
import { again, FOUR_TOKENS, inTime, outcome } from "../../../packages/conformance/test/live/expected";
import { freePort, startWrangler } from "../../../packages/worker/test/wrangler";
import { stop, whoami as call } from "../../sign-in/test/local";

// A conformance run waits for real leases, and Bun kills every child process when a test runs out of time.
setDefaultTimeout(240_000);

const IDS = { lead: "cv-lead", worker: "cv-worker", reviewer: "cv-reviewer" };
const AGENTS = { ...IDS, outsider: "cv-outsider" };
const ROLES = Object.keys(AGENTS) as (keyof typeof AGENTS)[];
/** Where the Worker is told that it is served. The tests reach it on this machine. */
const ORIGIN = "https://trial.example";
/** The address in the README, and in wrangler.jsonc until somebody fills it in. */
const PLACEHOLDER = "https://caravanserai-fixed-tokens.<your subdomain>.workers.dev";
/** A board that nobody made. */
const OTHER = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const own = Bun.JSONC.parse(read("../wrangler.jsonc")) as { vars: Record<string, unknown>; [member: string]: unknown };

/** Every line of the README's shell blocks, without the indent of the list it is in. */
const COMMANDS = [...read("../README.md").matchAll(/^ *```bash\n([\s\S]*?)^ *```$/gm)].flatMap(([, code]) => code!.trimEnd().split("\n").map((line) => line.trim()));

/** The one command of the README that `form` matches. */
function shown(form: RegExp): RegExpExecArray {
  const found = COMMANDS.map((line) => form.exec(line)).filter((match) => match !== null);
  if (found.length !== 1) throw new Error(`the README has ${found.length} commands like ${form}, not one`);
  return found[0]!;
}

/** Run Bun with `args` in `cwd` to its end. */
async function child(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const started = Bun.spawn([process.execPath, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: home(), USERPROFILE: home() } });
  const [code, out, err] = await Promise.all([started.exited, new Response(started.stdout).text(), new Response(started.stderr).text()]);
  return { code, out, err };
}

test("the config has the edges that the conformance command needs, and no more", () => {
  expect(own.vars.EDGES).toEqual(liveEdges(IDS));
});

describe.skipIf(!built)("the fixed-tokens example in workerd", () => {
  /** Stands in for the clone. The README puts the tokens beside it. */
  let clone: string;
  let board: string;
  let tokens: Record<keyof typeof AGENTS, string>;
  /** The text of tokens.json. */
  let list: string;
  let folder: string;
  let origin: string;
  let wrangler: Awaited<ReturnType<typeof startWrangler>>;

  /** The example's own config, with values of ours in `vars`. TOKENS is a secret on a deployed Worker, which sees the same text. */
  function configure(vars: Record<string, unknown> = {}, name = "wrangler.json"): void {
    const main = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    writeFileSync(join(folder, name), JSON.stringify({ ...own, main, vars: { ...own.vars, ORIGIN, BOARD_ID: board, TOKENS: list, ...vars } }));
  }

  /** Deploy other `vars`, and wait until `check` sees them. */
  async function redeploy(vars: Record<string, unknown>, check: () => Promise<boolean>): Promise<void> {
    configure(vars);
    const end = Date.now() + 30_000;
    while (!(await check().catch(() => false))) {
      if (Date.now() > end) throw new Error(`the new vars never came:\n${wrangler.log()}`);
      await Bun.sleep(100);
    }
  }

  const whoami = (token: string) => call(origin, board, { authorization: `Bearer ${token}` });
  /** What each of the four tokens gets, by role. */
  const everyone = async () => Object.fromEntries(await Promise.all(ROLES.map(async (role) => [role, await whoami(tokens[role])] as const)));
  const homeOf = (id: string) => fetch(`${origin}/boards/${id}/home`);
  const homeIs = (id: string, status: number) => async () => (await homeOf(id)).status === status;
  /** The OAuth metadata of the board's MCP endpoint. To ask for it makes no board. */
  const metadataOf = (id: string) => fetch(`${origin}/.well-known/oauth-protected-resource/boards/${id}/mcp`);
  const cardOf = (id: string) => fetch(`${origin}/boards/${id}/.well-known/agent-card.json`);
  /** What each address of the board `id` answers, with a good token where one is read. */
  const answers = async (id: string) => [(await homeOf(id)).status, (await cardOf(id)).status, (await metadataOf(id)).status, (await call(origin, id, { authorization: `Bearer ${tokens.lead}` }))[0]];
  /** For a test that needs the board, so that it also works when it runs alone. */
  const made = async () => expect((await homeOf(board)).status).toBe(200);
  /** The list with a change to the entry of one agent. */
  const listWith = (agent: string, change: object) => JSON.stringify((JSON.parse(list) as { agent: string }[]).map((entry) => (entry.agent === agent ? { ...entry, ...change } : entry)));

  beforeAll(async () => {
    const beside = scratch();
    clone = join(beside, "clone");
    mkdirSync(clone);
    // The commands that make the board ID and the tokens, in the README's order.
    const CLI = "bun packages/cli/src/main.ts ";
    for (const command of COMMANDS) {
      if (command.startsWith("mkdir ")) mkdirSync(join(clone, command.slice("mkdir ".length)));
      if (!command.startsWith(CLI)) continue;
      const args = command.slice(CLI.length).split(" ");
      const { code, out, err } = await run(args, { cwd: clone });
      if (code !== 0) throw new Error(`${command} ended with ${code}: ${err}`);
      if (args[0] !== "init") continue;
      // No address is signed, so no ticket for this folder can be mistaken for the Worker's.
      expect(out).toBe("");
      board = /made board (\S+) in /.exec(err)![1]!;
    }
    const [, testArgs] = shown(/^bun packages\/conformance\/src\/main\.ts (.*)$/);
    const folderOf = join(clone, /--tokens (\S+)/.exec(testArgs!)![1]!);
    tokens = Object.fromEntries(ROLES.map((role) => [role, readFileSync(join(folderOf, `${role}.token`), "utf8").trim()])) as typeof tokens;
    expect(new Set(Object.values(tokens)).size).toBe(4);
    // What the README uploads, from the folder of the example.
    list = readFileSync(join(clone, "examples/fixed-tokens", shown(/^bunx wrangler secret put TOKENS < (\S+)$/)[1]!), "utf8");

    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    folder = mkdtempSync(join(tmpdir(), "caravanserai-fixed-tokens-"));
    configure();
    // The Worker sees https requests for its own address, as it does when it is deployed.
    wrangler = await startWrangler(port, { cwd: folder, config: "wrangler.json", args: ["--persist-to", "state", "--host", new URL(ORIGIN).host, "--upstream-protocol", "https"] });
  }, 240_000);

  afterAll(async () => {
    await stop(wrangler?.child, folder);
    await cleanUp();
  }, 60_000);

  test("the first request for the home record makes the board", async () => {
    expect((await cardOf(board)).status).toBe(404);
    const answer = await homeOf(board);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ board, home: `${ORIGIN}/boards/${board}` });
  });

  test("it makes and serves no other board", async () => {
    await made();
    expect(await answers(OTHER)).toEqual([404, 404, 404, 404]);
    expect(await answers(board)).toEqual([200, 200, 200, 200]);
  });

  test("each token is its own agent, and a made-up one is nobody", async () => {
    await made();
    expect(await everyone()).toEqual(Object.fromEntries(ROLES.map((role) => [role, [200, AGENTS[role]]])));
    expect(await whoami("made-up")).toEqual([401]);
  });

  test("the README's commands print the ticket and give a clean conformance run", async () => {
    // As in the README, with the address on this machine in place of the Worker's.
    const here = (text: string) => text.replaceAll(PLACEHOLDER, origin).replaceAll("<board ID>", board);
    const [, script, address] = shown(/^bun -e '([^']*)' "([^"]*)"$/);
    const printed = await child(["-e", script!, here(address!)], ROOT);
    expect(printed).toEqual({ code: 0, out: expect.stringMatching(/^caravanserai:1\/\S+\n$/), err: "" });
    const ticket = printed.out.trim();
    expect(ticket).toEndWith(`&home=${encodeURIComponent(`${ORIGIN}/boards/${board}`)}`);

    const [, main, options] = shown(/^bun (packages\/conformance\/src\/main\.ts) (.*) > \.\.\/trial-report\.json$/);
    const args = here(options!).replace('"<ticket>"', ticket).split(" ");
    const logged = wrangler.log().length;
    // Made again only when this machine was too slow for a lease of a run.
    const runs: Awaited<ReturnType<typeof child>>[] = [];
    const report = await inTime(async () => {
      const ended = await child([join(ROOT, main!), ...args], clone);
      runs.push(ended);
      if (ended.out === "") throw new Error(`no report, and exit code ${ended.code}: ${ended.err}`);
      return JSON.parse(ended.out) as Report;
    });
    const { code, err } = runs.at(-1)!;
    // It says what it writes and which item it is at, and names no trouble.
    expect({ code, trouble: err.split("\n").filter((line) => !/^(This writes about .*|Item \d+: .*|)$/.test(line)) }).toEqual({ code: 0, trouble: [] });
    expect(report.run.ended).toBeNull();
    // Item 16 has only its gap open: the wake events came.
    expect(outcome(report)).toEqual(runs.length === 1 ? FOUR_TOKENS : again(FOUR_TOKENS));
    expect(report.counts).toEqual({ passed: 12, failed: 0, not_checked: 15 });
    expect(report.written.cards_left_open).toBe(0);
    for (const secret of Object.values(tokens)) for (const form of [secret, btoa(secret)]) for (const { out, err } of runs) expect((out + err).includes(form)).toBe(false);
    // Nothing that the run sent is a fault of the Worker.
    expect(wrangler.log().slice(logged)).not.toMatch(/error| failed/i);
  });

  test.each([
    ["with a slash at its end", "slash", `${ORIGIN}/`],
    ["that nobody filled in", "unset", PLACEHOLDER],
    ["with a password in it", "password", "https://lead:made-up-password@trial.example"],
  ])("an ORIGIN %s stops the Worker at its start, and it says why", async (_, name, value) => {
    // In a server of its own: the Worker's end is the end of the server.
    configure({ ORIGIN: value }, `${name}.json`);
    const started = startWrangler(await freePort(), { cwd: folder, config: `${name}.json`, args: ["--persist-to", name] });
    const { message } = await started.then(() => { throw new Error("it started"); }, (cause: Error) => cause);
    // Without the value: whatever stands there by mistake does not belong in a log.
    const said = Bun.stripANSI(message).split("\n").filter((line) => line.includes("Uncaught TypeError: ORIGIN must be like"));
    expect(said).not.toBeEmpty();
    expect(said.join("\n")).not.toContain(value);
  });

  describe("with other settings", () => {
    beforeEach(made);
    // From the good settings each time, so that no test takes the answer to the one before for its own.
    afterEach(() => redeploy({}, async () => (await homeIs(board, 200)()) && (await whoami(tokens.lead))[0] === 200), 60_000);

    test("without the list nobody gets in, and the home record is still there", async () => {
      await redeploy({ TOKENS: undefined }, async () => (await whoami(tokens.lead))[0] === 503);
      expect((await homeOf(board)).status).toBe(200);
    });

    test("a list with a token that never ends lets nobody in", async () => {
      await redeploy({ TOKENS: listWith(AGENTS.outsider, { expires_at: undefined }) }, async () => (await whoami(tokens.lead))[0] === 503);
      expect(await everyone()).toEqual(Object.fromEntries(ROLES.map((role) => [role, [503]])));
    });

    test("a token that has ended is refused, and the others still work", async () => {
      await redeploy({ TOKENS: listWith(AGENTS.lead, { expires_at: Date.now() - 1000 }) }, async () => (await whoami(tokens.lead))[0] === 401);
      expect(await everyone()).toEqual(Object.fromEntries(ROLES.map((role) => [role, role === "lead" ? [401] : [200, AGENTS[role]]])));
    });

    test("with a wrong ORIGIN nothing is made or signed", async () => {
      await redeploy({ ORIGIN: "https://other.example", BOARD_ID: OTHER }, homeIs(board, 404));
      expect((await homeOf(OTHER)).status).toBe(404);
      // The metadata shows which settings are in force, and makes no board.
      await redeploy({ BOARD_ID: OTHER }, async () => (await metadataOf(OTHER)).status === 200);
      // The request at the wrong address left no board behind.
      expect((await cardOf(OTHER)).status).toBe(404);
      // The first address is permanent, so this is the first.
      expect(await (await homeOf(OTHER)).json()).toMatchObject({ home: `${ORIGIN}/boards/${OTHER}` });
      // The board of the settings before is still stored, and no longer served.
      expect(await answers(board)).toEqual([404, 404, 404, 404]);
    });
  });
});
