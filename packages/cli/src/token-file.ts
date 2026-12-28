// The files the tokens go to. A token is written to a new file that only its
// owner can open, and nowhere else: tokens.json gets its hash. The file is
// closed to others before the token is in it, or no token is written.

import { closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, type Stats, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { makeDirs, syncDir } from "./edit";
import { CliError, errorCode, reason, say } from "./output";

/** A new token: 256 random bits. The prefix says what the string is, to a person and to a scanner that looks for leaked secrets. Nothing may depend on it. */
export function newToken(): string {
  return `cvsr_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}

/** The ID of a token: the start of its SHA-256. It is plain in tokens.json, and does not change when other entries go. */
export const idOf = (sha256: string): string => sha256.slice(0, 8);

/** Where a token goes. */
export interface TokenFile {
  path: string;
  /** What a message calls the file, and the folder it is directly in. A path from the command line is not repeated: it could be a token, typed in the wrong place. */
  name: string;
  folder: string;
}

/** What is at `path`, or undefined when there is nothing. An error names only the `folder`: the name of the file has the agent in it, and that could be a token, typed in the wrong place. */
function look(path: string, folder: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (e) {
    if (errorCode(e) === "ENOENT") return undefined;
    throw new CliError(`${folder} cannot be read (${errorCode(e) ?? reason(e)})`);
  }
}

/** Where the token of `agent` goes: the file `given` on the command line, or the one that docs/connect.mdx names. Throws when its folder will not do. */
export function tokenFile(agent: string, given: string | undefined): TokenFile {
  let file: TokenFile;
  if (given !== undefined) file = { path: resolve(given), name: "the file that --token-file names", folder: "the folder of the file that --token-file names" };
  else {
    // A slash would make a folder, and Windows keeps a colon for itself. Any other spelling would be a file nobody can guess.
    if (!/^[A-Za-z0-9][A-Za-z0-9._@+-]{0,99}$/.test(agent)) throw new CliError("this agent ID cannot be a file name. Say where the token goes with --token-file");
    const folder = join(homedir(), ".config", "caravanserai");
    const path = join(folder, `${agent}.token`);
    file = { path, name: path, folder };
  }
  const folder = look(dirname(file.path), file.folder);
  // A folder that is made for a typing mistake helps nobody.
  if (!folder && given !== undefined) throw new CliError(`${file.folder} does not exist`);
  // Such as a config folder kept in a repository.
  if (folder?.isSymbolicLink()) throw new CliError(`${file.folder} is a link, so the token could end up in another place. Give the real path with --token-file`);
  return file;
}

/** Whether there is anything at the path of `file`. */
export const isThere = (file: TokenFile): boolean => look(file.path, file.folder) !== undefined;

/** The token in `file`, or undefined when there is no such file. */
export function tokenIn(file: TokenFile): string | undefined {
  const stat = look(file.path, file.folder);
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) throw new CliError(`${file.name} is a link. Give the real path with --token-file`);
  if (!stat.isFile()) throw new CliError(`${file.name} is not a file`);
  try {
    return readFileSync(file.path, "utf8").trim();
  } catch (e) {
    throw new CliError(`${file.name} cannot be read (${errorCode(e) ?? reason(e)})`);
  }
}

/** Remove a file whose token never got into the list, or say that it is left. */
export function removeToken(file: TokenFile): void {
  try {
    rmSync(file.path, { force: true });
  } catch (e) {
    say(`${file.name} cannot be removed (${errorCode(e) ?? reason(e)}). The token in it works nowhere`);
  }
}

const failed = (file: TokenFile, why: string) => new CliError(`the token file cannot be made in ${file.folder}, and no token was written: ${why}`);

/** Write `token` to a new file for its owner only, and flush it. On failure there is no file. `instead` is the file whose place it will take, and whose owner it gets. */
export function writeToken(file: TokenFile, token: string, instead?: TokenFile): void {
  try {
    makeDirs(dirname(file.path), []);
    if (process.platform === "win32") writeOnWindows(file, token);
    else writeOnUnix(file, token, instead);
    syncDir(dirname(file.path));
  } catch (e) {
    throw e instanceof CliError ? e : failed(file, errorCode(e) ?? reason(e));
  }
}

function writeOnUnix(file: TokenFile, token: string, instead: TokenFile | undefined): void {
  // This refuses a link too, also one that points nowhere.
  const opened = openSync(file.path, "wx", 0o600);
  try {
    // The umask may have taken the owner's own rights away.
    fchmodSync(opened, 0o600);
    // There a folder can pass on a list of who else may read, which counts whatever the mode.
    if (process.platform === "darwin") ask(file, "/bin/chmod", "-N", file.path);
    const made = fstatSync(opened);
    // A Windows drive under WSL is such a file system. Not so a Windows folder
    // in Docker Desktop: it keeps the mode, which means nothing on Windows.
    if (made.mode & 0o077) throw failed(file, "its file system keeps no file modes, so other users could read it. Say another place with --token-file");
    // Root replaces the token of the user that the agent runs as.
    const owner = instead && lstatSync(instead.path);
    if (owner && owner.uid !== made.uid) fchownSync(opened, owner.uid, owner.gid);
    writeFileSync(opened, `${token}\n`);
    fsyncSync(opened);
  } catch (e) {
    rmSync(file.path, { force: true });
    throw e;
  } finally {
    closeSync(opened);
  }
}

/**
 * Windows has no modes: a new file takes the rights of its folder, and these
 * may let others in, inside the user's profile too. So the file is made in a
 * new folder that is closed first, gets rights of its own, and keeps them when
 * it is moved to its place.
 */
function writeOnWindows(file: TokenFile, token: string): void {
  const folder = `${file.path}.${crypto.randomUUID()}`;
  mkdirSync(folder);
  let linked = false;
  try {
    const me = /"(S-1-[\d-]+)"\s*$/.exec(ask(file, ofWindows("whoami.exe"), "/user", "/fo", "csv", "/nh"))?.[1];
    if (me === undefined) throw failed(file, "whoami.exe does not say who you are");
    closeToOthers(file, folder, folder, me, "(OI)(CI)F");
    const path = join(folder, "token");
    const opened = openSync(path, "wx");
    try {
      closeToOthers(file, path, folder, me, "F");
      writeFileSync(opened, `${token}\n`);
      fsyncSync(opened);
    } finally {
      closeSync(opened);
    }
    // A second name for the same file. Unlike a rename, it is refused when there is a file.
    linkSync(path, file.path);
    linked = true;
  } finally {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      if (linked) removeToken(file);
      throw e;
    }
  }
}

/** Run a program of the system that helps to close the file, and return what it prints. */
function ask(file: TokenFile, program: string, ...args: string[]): string {
  const ran = Bun.spawnSync([program, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  if (ran.exitCode !== 0) throw failed(file, `${basename(program)}, which closes it to other users, ended with ${ran.exitCode}`);
  return ran.stdout.toString();
}

/** A program of Windows by its full path: Git Bash has a `whoami` of its own. */
const ofWindows = (name: string): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);

const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
/** How Windows writes some accounts in a list of rights. */
const SHORT: Record<string, string> = { [SYSTEM]: "SY", [ADMINISTRATORS]: "BA", "S-1-5-19": "LS", "S-1-5-20": "NS" };
const short = (sid: string): string => SHORT[sid] ?? (/^S-1-5-21-.*-500$/.test(sid) ? "LA" : sid);

/**
 * Whether the rights in `list`, as Windows writes them, let only the user
 * `me`, the system and administrators in, and pass nothing on from the
 * folder. The Administrator of this machine is LA there, and the one of a
 * domain a whole SID, so `me` may have either form. But only one of them: the
 * other would be another account.
 */
export function onlyFor(list: string, me: string): boolean {
  // D, P for "nothing from the folder", and an entry for each account.
  const entries = /^D:P(?:AI)?((?:\(A;(?:OICI)?;FA;;;[^;()]+\))+)$/.exec(list)?.[1] ?? "";
  const who = [...entries.matchAll(/;([^;()]+)\)/g)].map((m) => m[1]!);
  const mine = who.find((one) => one === me || one === short(me));
  return mine !== undefined && who.every((one) => [mine, short(SYSTEM), short(ADMINISTRATORS)].includes(one));
}

/**
 * Let only the user `me`, the system and administrators open `path`, whatever
 * its folder allows, and read that back. `scratch` is a folder for the answer:
 * what icacls prints has the names of accounts in the language of the system,
 * and what it saves has their SIDs.
 */
function closeToOthers(file: TokenFile, path: string, scratch: string, me: string, rights: string): void {
  ask(file, ofWindows("icacls.exe"), path, "/inheritance:r", "/grant:r", ...[me, SYSTEM, ADMINISTRATORS].map((sid) => `*${sid}:${rights}`));
  const saved = join(scratch, "rights");
  ask(file, ofWindows("icacls.exe"), path, "/save", saved);
  // The name of the file, and then its list.
  const list = readFileSync(saved, "utf16le").trimEnd().split(/\r?\n/).at(-1)!;
  rmSync(saved);
  if (!onlyFor(list, me)) throw failed(file, "Windows does not say that it is closed to other users");
}
