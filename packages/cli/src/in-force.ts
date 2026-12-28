// How a command learns whether a running server has taken its change. After
// each look at its files (live.ts) the server says in boards/in-force.json
// what it has in force: the SHA-256 of the token list and of the policy.
//
// A command removes that file once its change is made, and then waits for the
// server to write it again. The removal is what makes the answer true. A file
// that is there afterwards was written after the change, by a server that is
// alive, and names what that had in force then. Without the removal, the file
// of a server that was killed could name the very text that a change brings
// back. The command would then call a token dead that another server still takes.

import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fchownSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { type EdgeRule, loadConfig, loadTokens, type StaticToken } from "@caravanserai/standalone";
import { insist, type ServerState, serverState } from "./edit";
import { errorCode, reason, say } from "./output";
import { loadBytes, type SetupPaths } from "./setup";

/** How long a command waits for a server that it knows of. */
const WAIT_MS = 10_000;
/** How long it waits for one that it does not see to put the file back. */
const BACK_MS = 3_000;
/** When it says that it waits. */
const SAY_MS = 2_000;
const POLL_MS = 100;
/** How long a look has to hang to say that the files cannot be read. */
const READ_MS = 1_000;
/** A look at the end of the wait gets at least this long when a server is known. */
const LOOK_MS = 200;
/** After a gap like this the command was not just held up: it stood still, as with Ctrl-Z, or when the machine sleeps. */
const STILL_MS = 500;
/** How long it waits at least after that, as what it knows is old. */
const MORE_MS = 1_000;

const fileIn = (boards: string): string => join(boards, "in-force.json");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Remove the file at `path`, and return whether there was one. */
function remove(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (e) {
    if (errorCode(e) === "ENOENT") return false;
    throw e;
  }
}

/**
 * What the server says at the end of a look. Without `policy` it cannot tell
 * yet which one stays in force. It then says "", which no file has as its
 * digest, so it confirms the token list alone. Throws when it cannot write:
 * the next look tries again.
 */
export function writeInForce(boards: string, tokens: Uint8Array, policy: Uint8Array | undefined): void {
  const next = `${fileIn(boards)}.new`;
  // A server that was killed can have left one.
  remove(next);
  const file = openSync(next, "wx", 0o600);
  try {
    if (process.platform !== "win32") {
      fchmodSync(file, 0o600);
      // Made by root, the commands of the user the boards belong to could not read it.
      const { uid, gid } = statSync(boards);
      if (process.getuid?.() === 0) fchownSync(file, uid, gid);
    }
    writeFileSync(file, `${JSON.stringify({ v: 1, tokens: sha256(tokens), policy: policy ? sha256(policy) : "" })}\n`);
  } finally {
    closeSync(file);
  }
  renameSync(next, fileIn(boards));
}

/** Take back what the server said, when it stops. */
export function removeInForce(boards: string): void {
  for (const path of [fileIn(boards), `${fileIn(boards)}.new`]) {
    try {
      remove(path);
    } catch {
      // A command removes it before it believes one, so it misleads nobody.
    }
  }
}

/** What a command found and did right after its change. */
export interface Asked {
  seen: ServerState;
  /** Whether a server had left word before the change. */
  left: boolean;
  /** Why the file could not be removed. */
  failed?: string;
}

/** Under `editing`, after the last file was replaced. */
export function askServer({ boards }: SetupPaths): Asked {
  const seen = serverState(boards);
  try {
    // Another command that waits may be reading it.
    return { seen, left: insist(() => remove(fileIn(boards))) };
  } catch (e) {
    return { seen, left: true, failed: errorCode(e) ?? reason(e) };
  }
}

/** Whether a user other than the owner can write what has this mode. Windows has no modes. */
const openToOthers = (mode: number): boolean => process.platform !== "win32" && (mode & 0o022) !== 0;

/** What the server says, or undefined while it says nothing that can be believed. */
async function readInForce(boards: string): Promise<{ tokens: string; policy: string } | undefined> {
  try {
    // Windows does not know the flag.
    const file = await open(fileIn(boards), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      const { uid, mode } = await file.stat();
      const isFile = (mode & constants.S_IFMT) === constants.S_IFREG;
      if (!isFile || openToOthers(mode) || (process.platform !== "win32" && uid !== (await stat(boards)).uid)) return undefined;
      text = await file.readFile("utf8");
    } finally {
      await file.close();
    }
    const { v, tokens, policy } = JSON.parse(text) as Record<string, unknown>;
    return v === 1 && typeof tokens === "string" && typeof policy === "string" ? { tokens, policy } : undefined;
  } catch {
    return undefined;
  }
}

/** What the file at `path` says now, or undefined while it is not the one with this digest. */
async function nowIn<T>(path: string, digest: string, loader: (text: string) => T): Promise<T | undefined> {
  // The server says nothing of it, maybe because no read of it ends.
  if (digest === "") return undefined;
  try {
    const bytes = await readFile(path);
    return sha256(bytes) === digest ? loadBytes(path, bytes, loader).value : undefined;
  } catch {
    return undefined;
  }
}

/** What a command looks for in the files that a server has in force. */
type Says<T> = (value: T) => boolean;

/**
 * What came of a change: no server was seen, one has it in force, one has a
 * file in force that no longer says what the command wrote, or why nobody can
 * tell.
 */
export type Outcome = "unseen" | "confirmed" | { undone: string } | { unconfirmed: string };

/**
 * Look once at what a server says. Returns undefined when that is nothing, and
 * "other" when it is not of the files as they are now. Calls `heard` as soon
 * as it says something, as the reads after that may hang.
 */
async function look(paths: SetupPaths, says: Says<StaticToken[]>, rows: Says<readonly EdgeRule[]> | undefined, heard: () => void): Promise<Outcome | "other" | undefined> {
  const said = await readInForce(paths.boards);
  if (!said) return undefined;
  heard();
  // Read after the file. What the server took cannot go back to an older
  // version, so if this is the text it names, it is in force now.
  const tokens = await nowIn(paths.tokens, said.tokens, loadTokens);
  if (!tokens) return "other";
  if (!says(tokens)) return { undone: paths.tokens };
  if (!rows) return "confirmed";
  const policy = await nowIn(paths.policy, said.policy, loadConfig);
  if (!policy) return "other";
  return rows(policy.edges) ? "confirmed" : { undone: paths.policy };
}

/**
 * Wait for what comes of a change. Not under `editing`, which would keep other
 * commands waiting. `says` looks at the token list in force. With `rows`,
 * board.json has to be in force as well, and that looks at its edges. The wait
 * ends also when a read does not.
 */
export async function outcomeOf(paths: SetupPaths, { seen, left, failed }: Asked, says: Says<StaticToken[]>, rows?: Says<readonly EdgeRule[]>): Promise<Outcome> {
  const { root, boards } = paths;
  if (failed !== undefined) return { unconfirmed: `${fileIn(boards)} cannot be removed (${failed}), so no server can be asked` };
  if (seen === "unseen" && !left) return "unseen";
  // Before anything in it is believed.
  if (openToOthers(statSync(boards).mode)) return { unconfirmed: `other users can write in ${boards}, so nothing there proves what a server does` };

  let back = false;
  const limit = () => (seen === "unseen" && !back ? BACK_MS : WAIT_MS);
  const late = () => `within ${limit() / 1_000} seconds`;
  // The time counted, also when the look under way began.
  let waited = 0;
  let start = 0;
  let now = performance.now();
  // A machine on which every gap is that long must not keep it waiting for ever.
  let stops = 5;
  const count = () => {
    const gap = performance.now() - now;
    now += gap;
    waited += gap;
    if (gap < STILL_MS || stops-- <= 0) return;
    waited = Math.min(waited, limit() - MORE_MS);
    // No read is to blame for the gap.
    start = waited;
  };
  // Cut off early, a look cannot tell whether a server is there after all. Without one the token would pass for refused.
  const least = () => (limit() === WAIT_MS ? LOOK_MS : READ_MS);
  let cut = () => {};
  const ticking = setInterval(() => {
    count();
    if (waited >= limit() && waited - start >= least()) cut();
  }, POLL_MS);
  const telling = setTimeout(() => say("waiting for the server to confirm it"), SAY_MS);
  try {
    for (;;) {
      count();
      start = waited;
      const over = new Promise<"cut">((done) => (cut = () => done("cut")));
      // One after the other, so no more than one read ever hangs.
      const found = await Promise.race([look(paths, says, rows, () => (back = true)), over]);
      count();
      if (found === "cut") {
        // Too short to say that the read hangs. A server is known then, and has not confirmed it.
        if (waited - start < READ_MS) break;
        return { unconfirmed: `the files in ${root} cannot be read ${late()}, so nobody can tell what a server has taken` };
      }
      if (found !== undefined && found !== "other") return found;
      if (waited >= limit()) break;
      await Bun.sleep(POLL_MS);
    }
  } finally {
    clearInterval(ticking);
    clearTimeout(telling);
  }
  if (seen === "open") return { unconfirmed: `a server has ${root} open, and has not confirmed this ${late()}` };
  if (seen !== "unseen") return { unconfirmed: `nobody can tell whether a server is running on ${root} (${seen.unknown}), and none has confirmed this ${late()}` };
  return back ? { unconfirmed: `a server is running on ${root}, and has not taken this ${late()}` } : "unseen";
}
