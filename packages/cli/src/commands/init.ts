// caravanserai init: make a setup (see setup.ts), or give the board of one
// its public address when init was run without.
//
// The first home record a board signs names its address for good. So the
// address comes from --url and nowhere else, and without it no record is
// signed.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BoardHost, HostOptions } from "@caravanserai/core/host";
import { type StandaloneConfig, standalonePolicy, staticTokens } from "@caravanserai/standalone";
import { isHomeAt, locatorOf, originOf, publicOrigin, ticketOf } from "../address";
import { type Command, usage } from "../args";
import { openHost, readPlaces } from "../boards";
import { editing } from "../edit";
import { CliError, commandLine, reason, result, say } from "../output";
import { checkBoards, signRecords } from "../server";
import { loadSettings, loadSetup, present, refuseUnfinished, type Setup, type SetupPaths, setupPaths } from "../setup";
import { readWasm } from "../wasm";

/** The policy of the Bun guide: alice hands out work, bob does it. */
export const STARTER_POLICY: StandaloneConfig = {
  edges: [
    { subject: "alice", action: "send:assign", resource: "bob" },
    { subject: "alice", action: "send:card.create", resource: "@board" },
    { subject: "bob", action: "send:card.claim", resource: "@board" },
    { subject: "bob", action: "send:card.heartbeat", resource: "@board" },
    { subject: "bob", action: "send:card.transition", resource: "@board" },
  ],
};

/** The policy file, one edge to a line. */
const policyText = () => `{\n  "edges": [\n${STARTER_POLICY.edges.map((e) => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]\n}\n`;
const settingsText = (url: string | undefined) => `${JSON.stringify({ url }, null, 2)}\n`;

const hostOptions = (paths: SetupPaths, wasm: Uint8Array<ArrayBuffer>, url: string | undefined, policy: HostOptions["policy"]) => ({
  dir: paths.boards,
  wasm,
  policy,
  onError: (e: unknown, { board, during }: { board: string; during: string }) => say(`board ${board}: ${during} failed: ${reason(e)}`),
  warn: say,
  ...(url !== undefined && { locator: (board: string) => locatorOf(url, board) }),
});

/** Remove what an init made, last first. Returns what could not be removed. */
function undo(files: string[], dirs: string[]): string[] {
  for (const [i, path] of files.entries()) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // The marker is the last one, so it stays when anything does.
      return files.slice(i);
    }
  }
  for (const dir of dirs) {
    try {
      rmdirSync(dir);
    } catch {
      break; // Someone else put something in it. An empty directory blocks no retry either.
    }
  }
  return [];
}

/** Make the directory of a setup, for its owner only. Puts each one it makes in `made`, the innermost first, also when a later one fails. */
function makeRoot(root: string, made: string[]): void {
  const missing: string[] = [];
  for (let dir = root; !existsSync(dir) && dirname(dir) !== dir; dir = dirname(dir)) missing.unshift(dir);
  for (const dir of missing) {
    mkdirSync(dir, { mode: 0o700 });
    made.unshift(dir);
  }
}

/**
 * Make a setup with one board in `dir`, which must hold no part of one. With
 * `url`, the board signs its home record for it, and has a ticket. A failure
 * leaves nothing behind, or says what to remove.
 */
export async function createSetup(dir: string, url: string | undefined, wasm: Uint8Array<ArrayBuffer>): Promise<{ board: string; ticket?: string }> {
  const paths = setupPaths(dir);
  const files: string[] = [];
  const dirs: string[] = [];
  /** Make a file that is not there yet, for its owner only if `mode` says so. */
  const write = (path: string, text: string, mode?: number) => {
    const file = openSync(path, "wx", mode);
    // From here on it is ours to remove, also when it cannot be filled.
    files.unshift(path);
    try {
      writeFileSync(file, text);
    } finally {
      closeSync(file);
    }
  };
  try {
    makeRoot(paths.root, dirs);
    write(paths.unfinished, "caravanserai init makes this file first and removes it last.\n");
    mkdirSync(paths.boards, { mode: 0o700 });
    files.unshift(paths.boards);
    write(paths.policy, policyText());
    write(paths.tokens, "[]\n", 0o600);
    write(paths.settings, settingsText(url));
    const host = await openHost(hostOptions(paths, wasm, url, () => standalonePolicy(STARTER_POLICY)));
    let made: { board: string; key: string };
    try {
      made = await host.create();
      if (url !== undefined) await signRecords(host, url);
    } finally {
      await host.close();
    }
    rmSync(paths.unfinished);
    return { board: made.board, ...(url !== undefined && { ticket: ticketOf({ ...made, home: locatorOf(url, made.board) }) }) };
  } catch (e) {
    const left = undo(files, dirs);
    throw new CliError([
      `cannot set up a board in ${paths.root}: ${reason(e)}`,
      ...(left.length > 0 ? [`some of it is still there. Remove this, then try again: ${left.join(", ")}`] : []),
    ]);
  }
}

/**
 * A new server.json until it takes the old one's place, and the empty file in
 * `boards` that says an init made it. `boards` is init's own directory. The
 * one server.json is in is not, so a name there proves nothing.
 */
const stagedAs = (paths: SetupPaths, id: string) => ({ file: `${paths.settings}.${id}.new`, marker: join(paths.boards, `init.${id}.staged`) });
const MARKER = /^init\.([0-9a-f-]{36})\.staged$/;

/** Write a new server.json beside the old one. The marker goes first, so that a kill leaves no file without one. */
function stage({ file, marker }: ReturnType<typeof stagedAs>, text: string): void {
  closeSync(openSync(marker, "wx"));
  const opened = openSync(file, "wx");
  try {
    writeFileSync(opened, text);
  } finally {
    closeSync(opened);
  }
}

/** Remove a new server.json, and then its marker, or say why that cannot be done. */
function unstage({ file, marker }: ReturnType<typeof stagedAs>): void {
  let path = file;
  try {
    rmSync(path, { force: true });
    path = marker;
    rmSync(path, { force: true });
  } catch (e) {
    say(`${path} is left from an init that did not finish, and cannot be removed: ${reason(e)}`);
  }
}

/**
 * Give the boards of a setup without a public address `url`, and return their
 * tickets. The new server.json is written before any board is opened, so that
 * a full disk or a directory it cannot write to stops it while nothing has
 * changed. It takes the old one's place after the records are signed: cut
 * short in between, the same command finishes it, and with another address is
 * refused.
 *
 * Opening a board does what is due on it, such as expiring a lease or
 * settling an import that was cut short. So the boards are opened with the
 * policy in board.json, as `serve` opens them.
 */
async function giveAddress({ paths, config, tokens }: Setup, url: string, wasm: Uint8Array<ArrayBuffer>): Promise<string[]> {
  const live = () => readPlaces(paths.boards).places.filter((place) => place.movedTo === undefined);
  const checkHome = (board: string, home: string) => {
    if (!isHomeAt(home, board, url)) throw new CliError(`board ${board} is already signed for ${originOf(home, board) ?? home}, and keeps that address`);
  };
  // What is plain from the stores is refused before one is opened.
  for (const { board, record } of live()) if (record) checkHome(board, record.home);

  const id = crypto.randomUUID();
  const next = stagedAs(paths, id);
  let made = false;
  let signing = false;
  let host: BoardHost | undefined;
  try {
    const checked = staticTokens(tokens);
    made = true;
    stage(next, settingsText(url));
    host = await openHost(hostOptions(paths, wasm, url, () => standalonePolicy(config, { tokens: checked, warn: say })));
    checkBoards(paths.boards, host.boards(), checkHome);
    const [unopened] = host.unavailable();
    if (unopened) throw new CliError(`board ${unopened[0]} cannot be opened: ${unopened[1]}`);
    // An address in server.json that no board has would only be in the way of the board that comes later.
    if (live().length === 0) throw new CliError(`there is no board in ${paths.boards} to give an address to`);

    // With the lock on the boards, any other marker is from an init that was
    // killed, or from one that is about to be told that they are in use.
    for (const name of readdirSync(paths.boards)) {
      const other = MARKER.exec(name)?.[1];
      if (other !== undefined && other !== id) unstage(stagedAs(paths, other));
    }
    // Another init had the lock before this one, and took this file for a left one.
    if (!existsSync(next.file) || !existsSync(next.marker)) {
      unstage(next);
      stage(next, settingsText(url));
    }
    signing = true;
    await signRecords(host, url);
    renameSync(next.file, paths.settings);
    unstage(next);
  } catch (e) {
    if (made) unstage(next);
    const signed = live().some(({ board, record }) => record !== undefined && isHomeAt(record.home, board, url));
    throw new CliError([
      `cannot give the board in ${paths.root} its address: ${reason(e)}${signed ? "" : ". Nothing was signed"}`,
      // Before that, it is the reason that has to go first: the same command may only fail again.
      ...(signing && signed ? [`it is already signed for ${url} all the same, and that is permanent. To finish, run: ${commandLine("init", paths.root, "--url", url)}`] : []),
    ]);
  } finally {
    await host?.close();
  }
  return live().flatMap(({ record }) => (record ? [ticketOf(record)] : []));
}

export const init: Command = {
  name: "init",
  takes: "[dir]",
  most: 1,
  summary: "Make a directory with a board, a policy file and a token list",
  about: `Prints the board's ticket. "dir" is the current directory by default. It may
hold other files, but no part of a setup: init overwrites nothing.

The first address a board is given is permanent. Without --url the board has
none, and no ticket. Run init on the same directory again, with --url, to give
it one.`,
  options: {
    url: { value: "https://host", help: "The public address agents will reach the server at" },
  },
  async run({ positionals, options }) {
    const paths = setupPaths(positionals[0] ?? ".");
    let url: string | undefined;
    if (options.url !== undefined) {
      try {
        url = publicOrigin(options.url);
      } catch (e) {
        throw usage(`--url ${reason(e)}`, init);
      }
    }
    refuseUnfinished(paths);
    const there = present(paths);
    if (there.length === 4 && loadSettings(paths).url === undefined) {
      if (url === undefined) {
        throw new CliError(`${paths.root} already has a board. It has no public address yet. To give it one, run: ${commandLine("init", paths.root, "--url", "https://<host>")}`);
      }
      // For its errors. What counts is read again, once no other command changes it.
      loadSetup(paths.root);
      const address = url;
      for (const ticket of await editing(paths, () => giveAddress(loadSetup(paths.root), address, readWasm()))) result(ticket);
      say(`the board in ${paths.root} now has the address ${url}`);
      return;
    }
    if (there.length > 0) throw new CliError(`${paths.root} already has ${there.join(", ")}. init overwrites nothing`);

    const { board, ticket } = await createSetup(paths.root, url, readWasm());
    say(`made board ${board} in ${paths.root}`);
    if (ticket !== undefined) result(ticket);
    else {
      say("it has no public address, so it has no ticket yet. The first address it is given is permanent");
      say(`to give it one, run: ${commandLine("init", paths.root, "--url", "https://<host>")}`);
    }
    if (process.platform === "win32") say(`${paths.boards} holds the board's key, and has the permissions of the directory it is in. Keep it where only you can read`);
    say(`next, edit board.json and tokens.json there, then run: ${commandLine("serve", paths.root)}`);
  },
};
