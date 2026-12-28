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
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StaticToken } from "@caravanserai/standalone";
import { insist, type ServerState, serverState } from "./edit";
import { CliError, errorCode, reason, say } from "./output";
import { type Read, readTokens, type SetupPaths } from "./setup";

/** How long a command waits for a server that it knows of. */
const WAIT_MS = 10_000;
/** How long it waits for one that it does not see to put the file back. */
const BACK_MS = 3_000;
/** When it says that it waits. */
const SAY_MS = 2_000;
const POLL_MS = 100;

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
function readInForce(boards: string): { tokens: string; policy: string } | undefined {
  try {
    // Windows does not know the flag.
    const file = openSync(fileIn(boards), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      const { uid, mode } = fstatSync(file);
      const isFile = (mode & constants.S_IFMT) === constants.S_IFREG;
      if (!isFile || openToOthers(mode) || (process.platform !== "win32" && uid !== statSync(boards).uid)) return undefined;
      text = readFileSync(file, "utf8");
    } finally {
      closeSync(file);
    }
    const { v, tokens, policy } = JSON.parse(text) as Record<string, unknown>;
    return v === 1 && typeof tokens === "string" && typeof policy === "string" ? { tokens, policy } : undefined;
  } catch {
    return undefined;
  }
}

/** The token list as it is now, or undefined while it is not one. */
function listNow(paths: SetupPaths): Read<StaticToken[]> | undefined {
  try {
    return readTokens(paths);
  } catch (e) {
    if (e instanceof CliError) return undefined;
    throw e;
  }
}

/** Whether the file at `path` now has this digest. */
function has(path: string, digest: string): boolean {
  try {
    return sha256(readFileSync(path)) === digest;
  } catch {
    return false;
  }
}

/**
 * What came of a change: no server was seen, one has it in force, the list no
 * longer says what the command wrote, or why nobody can tell.
 */
export type Outcome = "unseen" | "confirmed" | "undone" | { unconfirmed: string };

/** Not under `editing`, which would keep other commands waiting. `says` looks at the token list as it is now. With `policyToo`, board.json has to be in force as well. */
export async function outcomeOf(paths: SetupPaths, { seen, left, failed }: Asked, says: (list: readonly StaticToken[]) => boolean, policyToo = false): Promise<Outcome> {
  const { root, boards } = paths;
  if (failed !== undefined) return { unconfirmed: `${fileIn(boards)} cannot be removed (${failed}), so no server can be asked` };
  if (seen === "unseen" && !left) return "unseen";
  // Before anything in it is believed.
  if (openToOthers(statSync(boards).mode)) return { unconfirmed: `other users can write in ${boards}, so nothing there proves what a server does` };

  const began = performance.now();
  let back = false;
  let told = false;
  for (;;) {
    const said = readInForce(boards);
    if (said) {
      back = true;
      // Read after the file. What the server took cannot go back to an older
      // version, so if this is the text it names, it is in force now.
      const list = listNow(paths);
      if (list && sha256(list.bytes) === said.tokens) {
        if (!says(list.value)) return "undone";
        if (!policyToo || has(paths.policy, said.policy)) return "confirmed";
      }
    }
    const waited = performance.now() - began;
    if (waited >= (seen === "unseen" && !back ? BACK_MS : WAIT_MS)) break;
    if (!told && waited >= SAY_MS) {
      told = true;
      say("waiting for the server to confirm it");
    }
    await Bun.sleep(POLL_MS);
  }
  const late = `within ${WAIT_MS / 1_000} seconds`;
  if (seen === "open") return { unconfirmed: `a server has ${root} open, and has not confirmed this ${late}` };
  if (seen !== "unseen") return { unconfirmed: `nobody can tell whether a server is running on ${root} (${seen.unknown}), and none has confirmed this ${late}` };
  return back ? { unconfirmed: `a server is running on ${root}, and has not taken this ${late}` } : "unseen";
}
