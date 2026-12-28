// Changes to the files of a setup, made so that a mistake or a kill loses
// nothing. One command at a time changes a setup, and `serve` starts under
// the same lock, so a server never starts with files from before a change that
// was already made. A file is replaced whole, by a rename: whoever reads it
// has the old text or the new one. Only the entries a command names change.
// The rest is a person's text, and stays as it is written.

import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, fchmodSync, fchownSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type EdgeRule, loadConfig, loadTokens, type StandaloneConfig, type StaticToken } from "@caravanserai/standalone";
import { namesIn } from "./boards";
import { CliError, errorCode, reason } from "./output";
import type { Read, SetupPaths } from "./setup";

/** How long a command waits for the one before it. */
const LOCK_MS = 10_000;

/** What is known of a server on the boards in a directory. */
export type ServerState = "unseen" | "open" | { unknown: string };

/**
 * Look at the lock that a host holds on `boards` for as long as it runs. It
 * is taken by whatever has the boards open, and the system drops it when that
 * process ends. One that this system does not see, of a server in WSL, in a
 * container or on another machine, looks like none.
 */
export function serverState(boards: string): ServerState {
  const path = join(boards, "host.lock");
  if (!existsSync(path)) return "unseen";
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 0");
    db.query("SELECT count(*) FROM sqlite_schema").get();
    return "unseen";
  } catch (e) {
    const code = errorCode(e) ?? reason(e);
    return code.startsWith("SQLITE_BUSY") ? "open" : { unknown: code };
  } finally {
    db?.close();
  }
}

/** Make the file of the lock, for its owner only whatever the umask, unless it is there. */
function makeLock(path: string, boards: string): void {
  let file: number;
  try {
    file = openSync(path, "wx", 0o600);
  } catch (e) {
    if (errorCode(e) === "EEXIST") return;
    throw e;
  }
  try {
    if (process.platform === "win32") return;
    fchmodSync(file, 0o600);
    // Made by root, it would keep out the user the boards belong to.
    const { uid, gid } = statSync(boards);
    if (process.getuid?.() === 0) fchownSync(file, uid, gid);
  } finally {
    closeSync(file);
  }
}

/**
 * Run `task` while no other command changes the setup and no server starts on
 * it. The lock is SQLite's, on a file nothing is ever written to: the system
 * drops it when the process ends, however it ends, so none is ever left over.
 * The wait for it ends when `signal` does, with its reason.
 */
export async function editing<T>(paths: SetupPaths, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  // First, for the error of a directory that cannot be read.
  namesIn(paths.boards);
  const path = join(paths.boards, "edit.lock");
  // It stays in a variable until the end: one that nothing refers to is collected, and the lock with it.
  let db: Database | undefined;
  try {
    try {
      makeLock(path, paths.boards);
      db = new Database(path, { readwrite: true });
      db.run("PRAGMA busy_timeout = 0");
      // No second file beside it, also after a kill.
      db.run("PRAGMA journal_mode = MEMORY");
      for (const end = performance.now() + LOCK_MS; ; await Bun.sleep(50)) {
        signal?.throwIfAborted();
        try {
          db.run("BEGIN IMMEDIATE");
          break;
        } catch (e) {
          if (!errorCode(e)?.startsWith("SQLITE_BUSY") || performance.now() > end) throw e;
        }
      }
    } catch (e) {
      signal?.throwIfAborted();
      const code = errorCode(e) ?? reason(e);
      throw new CliError(code.startsWith("SQLITE_BUSY") ? `another command is changing ${paths.root}. Run this again when it is done` : `${path} cannot be used (${code})`);
    }
    return await task();
  } finally {
    db?.close();
  }
}

/** What to say when no server has confirmed a change, and `why`. `until` is what a server may still do that has not taken it. */
export const unconfirmedNote = (why: string, until: string): string =>
  `${why}. Until it takes the change, ${until}. Its log may say why. A server of an older build reads the files only when it starts, so restart that one now. With a server of your own, do what makes it read them again`;

/** What to say when no server was seen after a token was taken away. */
export const unseenNote = (root: string): string =>
  `no server was seen on ${root}. One in WSL, in a container or on another machine may not show here. It takes the change by itself, and its log says so. If it is of an older build, restart it`;

/** What to say when `file` no longer has a change that was made a moment ago, and what to do once the person has looked at it. */
export const undoneNote = (file: string, then = "Look at the file, then run this again"): string =>
  `${file} was changed again since, and no longer says what this command wrote. An editor that saves an old copy does that. ${then}`;

/** Make `dir` and each directory above it that is missing, for its owner only whatever the umask. Puts each one it makes in `made`, the innermost first, also when a later one fails. */
export function makeDirs(dir: string, made: string[]): void {
  const missing: string[] = [];
  for (let at = dir; !existsSync(at) && dirname(at) !== at; at = dirname(at)) missing.unshift(at);
  for (const path of missing) {
    mkdirSync(path, { mode: 0o700 });
    made.unshift(path);
    chmodSync(path, 0o700);
  }
}

/** Flush the directory, so that a new name in it survives a crash of the machine. */
export function syncDir(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const opened = openSync(dir, "r");
    try {
      fsyncSync(opened);
    } finally {
      closeSync(opened);
    }
  } catch {
    // Some network file systems cannot. The change is made all the same.
  }
}

/** Rename or remove a file that is there. On Windows that fails while another program has it open, which is mostly over in a moment, so it is tried again for a second. */
export function insist<T>(change: () => T): T {
  for (const end = performance.now() + 1_000; ; Bun.sleepSync(50)) {
    try {
      return change();
    } catch (e) {
      const passes = process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(errorCode(e) ?? "");
      if (!passes || performance.now() > end) throw e;
    }
  }
}

/** Rename over a file that is there. `check` runs before each try, and stops it when it throws. */
export function renameOver(from: string, to: string, check?: () => void): void {
  insist(() => {
    check?.();
    renameSync(from, to);
  });
}

/** Remove a file that was to replace another one, if it is there. One that stays holds no secret, and nothing reads it. So this never fails: that would call a change that was made a failure. */
function drop(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // It stays.
  }
}

/** Put `text` in place of what `file` was read from. When that cannot be done, or the file has changed since, it throws, and the file is as it was. */
export function replaceFile(file: Read<unknown>, text: string): void {
  let next: string | undefined;
  try {
    // A link stays a link: what it points to is replaced.
    const target = realpathSync(file.path);
    const { mode, uid, gid } = statSync(target);
    const path = `${target}.${crypto.randomUUID()}.new`;
    const opened = openSync(path, "wx", 0o600);
    next = path;
    try {
      if (process.platform !== "win32") {
        const mine = statSync(path);
        if (mine.uid !== uid || mine.gid !== gid) {
          try {
            fchownSync(opened, uid, gid);
          } catch {
            throw new CliError(`${file.path} belongs to another user or group, and would not after this change. Run this as its owner`);
          }
        }
        fchmodSync(opened, mode & 0o7777);
      }
      writeFileSync(opened, text);
      fsyncSync(opened);
    } finally {
      closeSync(opened);
    }
    // A program that does not take the lock, such as an editor, can still write between this and the rename.
    const unchanged = () => {
      if (!readFileSync(target).equals(file.bytes)) throw new CliError(`${file.path} changed while this ran, so it is left as it is. Run this again`);
    };
    try {
      renameOver(path, target, unchanged);
    } catch (e) {
      // A network file system can say so of a rename that it made.
      if (readFileSync(target, "utf8") !== text) throw e;
      // It is still there when another program wrote the same text.
      drop(path);
    }
    syncDir(dirname(target));
  } catch (e) {
    if (next !== undefined) drop(next);
    if (e instanceof CliError) throw e;
    throw new CliError(`${file.path} cannot be replaced (${errorCode(e) ?? reason(e)}), so it is left as it is`);
  }
}

interface Span {
  start: number;
  end: number;
}

/** The array in `text`, which is the whole value or the member `member` of an object, and each of its items. `text` is known to be valid JSON. */
function arrayIn(text: string, member: string | undefined): { open: number; close: number; items: Span[] } {
  const token = /"(?:[^"\\]|\\.)*"|[[\]{},:]|[^\s"[\]{},:]+/g;
  /** The depth the array opens at. */
  const at = member === undefined ? 0 : 1;
  let depth = 0;
  let open = -1;
  let name: string | undefined;
  let start = -1;
  let end = 0;
  const items: Span[] = [];
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const [t] = m;
    if (open === -1) {
      if (t === "[" && depth === at && (member === undefined || name === member)) open = m.index;
      else if (depth === 1 && t.startsWith('"')) name = JSON.parse(t) as string;
    } else if (depth === at + 1 && (t === "," || t === "]")) {
      if (start !== -1) items.push({ start, end });
      start = -1;
      if (t === "]") return { open, close: m.index, items };
    } else {
      if (start === -1) start = m.index;
      end = m.index + t.length;
    }
    if (t === "[" || t === "{") depth++;
    if (t === "]" || t === "}") depth--;
  }
  throw new Error("no such array");
}

/** `text` with items of its array replaced, or removed for undefined, and others added at the end. Every other character stays, but for the comma and the blanks next to one that is removed. */
export function editItems(text: string, member: string | undefined, changed: ReadonlyMap<number, string | undefined>, added: readonly string[]): string {
  let { open, close, items } = arrayIn(text, member);
  const splice = (from: number, to: number, by: string) => {
    text = text.slice(0, from) + by + text.slice(to);
    ({ open, close, items } = arrayIn(text, member));
  };
  // The last one first, so that the numbers of the others hold.
  for (const [i, item] of [...changed].sort(([a], [b]) => b - a)) {
    const { start, end } = items[i]!;
    if (item !== undefined) splice(start, end, item);
    else if (i + 1 < items.length) splice(start, items[i + 1]!.start, "");
    else if (i > 0) splice(items[i - 1]!.end, end, "");
    else splice(open + 1, close, "");
  }
  if (added.length === 0) return text;
  const last = items.at(-1);
  if (last) {
    // What stands before the last item goes before each new one.
    const before = items.length > 1 ? text.slice(items.at(-2)!.end, last.start).replace(/^\s*,/, "") : text.slice(open + 1, last.start);
    splice(last.end, last.end, added.map((item) => `,${before}${item}`).join(""));
  } else {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const indent = /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", open) + 1))![0];
    splice(open + 1, close, `${added.map((item) => `${eol}${indent}  ${item}`).join(",")}${eol}${indent}`);
  }
  return text;
}

/** Replace `file` with `text`, once its own loader reads from that what the change was to make. */
function replaceChecked<T>(file: Read<T>, text: string, loader: (text: string) => T, meant: T): void {
  if (!Bun.deepEquals(loader(text), meant)) throw new Error(`the change to ${file.path} would not say what it should, so it was not made`);
  replaceFile(file, text);
}

/** Change entries of the token list by their number, or remove them for undefined, and add others at the end. */
export function changeTokens(file: Read<StaticToken[]>, changed: ReadonlyMap<number, StaticToken | undefined>, added: readonly StaticToken[]): void {
  const texts = new Map([...changed].map(([i, entry]) => [i, entry && JSON.stringify(entry)]));
  const text = editItems(file.text, undefined, texts, added.map((entry) => JSON.stringify(entry)));
  const kept = file.value.flatMap((entry, i) => (changed.has(i) ? (changed.get(i) ?? []) : entry));
  replaceChecked(file, text, loadTokens, [...kept, ...added]);
}

/** Add rows at the end of the policy's edges. */
export function addEdges(file: Read<StandaloneConfig>, rows: readonly EdgeRule[]): void {
  const text = editItems(file.text, "edges", new Map(), rows.map((row) => JSON.stringify(row)));
  replaceChecked(file, text, loadConfig, { ...file.value, edges: [...file.value.edges, ...rows] });
}
