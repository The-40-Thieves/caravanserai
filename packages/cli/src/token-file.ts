// The files the tokens go to. A token is written to a new file that only its
// owner can open, and nowhere else: tokens.json gets its hash. The file is
// closed to others before the token is in it, or no token is written.

import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, rmSync, statSync, type Stats, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";
import { makeDirs, syncDir } from "./edit";
import { CliError, errorCode, reason, say } from "./output";

/** A new token: 256 random bits. The prefix says what the string is, to a person and to a scanner that looks for leaked secrets. No check of a token may depend on it. */
export function newToken(): string {
  return `cvsr_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}

/** Whether `text` has the form of such a token, given where something else goes. */
export const isToken = (text: string): boolean => /^cvsr_[A-Za-z0-9_-]{43}$/.test(text);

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

/** Whether both paths lead to one folder, however they are written: through a link, or in capitals where those are the same. */
function sameFolder(a: string, b: string): boolean {
  const [one, other] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
  // Some file systems number nothing.
  return resolve(a) === resolve(b) || (one.ino !== 0n && one.ino === other.ino && one.dev === other.dev);
}

/** Where the token of `agent` goes: the file `given` on the command line, or the one that docs/connect.mdx names. Throws when its folder will not do, such as `boards`, where the server removes files. */
export function tokenFile(agent: string, given: string | undefined, boards: string): TokenFile {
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
  // Also a name that nothing there has now: a later version may take it.
  if (folder && sameFolder(dirname(file.path), boards)) throw new CliError(`${file.folder} is where the boards are, and the server and the commands remove files there. Say another place with --token-file`);
  return file;
}

/** Whether there is anything at the path of `file`. */
export const isThere = (file: TokenFile): boolean => look(file.path, file.folder) !== undefined;

/** A file with a token as it was when it was read. */
export interface Held {
  token: string;
  /** Its owner, and who may open it. Both mean nothing on Windows. */
  uid: number;
  mode: number;
}

/** What `file` holds, or undefined when there is no such file. */
export function tokenIn(file: TokenFile): Held | undefined {
  const stat = look(file.path, file.folder);
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) throw new CliError(`${file.name} is a link. Give the real path with --token-file`);
  if (!stat.isFile()) throw new CliError(`${file.name} is not a file`);
  try {
    // Open once, so that the owner and the mode are of the file that this token is in, whatever is put at its path meanwhile. Windows does not know the flag.
    const opened = openSync(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const { uid, mode } = fstatSync(opened);
      return { token: readFileSync(opened, "utf8").trim(), uid, mode };
    } finally {
      closeSync(opened);
    }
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

/** Write `token` to a new file for its owner only, and flush it. On failure there is no file. */
export function writeToken(file: TokenFile, token: string): void {
  try {
    makeDirs(dirname(file.path), []);
    if (process.platform === "win32") writeOnWindows(file, token);
    else writeOnUnix(file, token);
    syncDir(dirname(file.path));
  } catch (e) {
    throw e instanceof CliError ? e : failed(file, errorCode(e) ?? reason(e));
  }
}

function writeOnUnix(file: TokenFile, token: string): void {
  // This refuses a link too, also one that points nowhere.
  const opened = openSync(file.path, "wx", 0o600);
  try {
    // The umask may have taken the owner's own rights away.
    fchmodSync(opened, 0o600);
    // There a folder can pass on a list of who else may read, which counts whatever the mode.
    if (process.platform === "darwin") {
      const { exitCode } = Bun.spawnSync(["/bin/chmod", "-N", file.path], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      if (exitCode !== 0) throw failed(file, `chmod, which closes it to other users, ended with ${exitCode}`);
    }
    const made = fstatSync(opened);
    // A Windows drive under WSL is such a file system. Not so a Windows folder
    // in Docker Desktop: it keeps the mode, which means nothing on Windows.
    if (made.mode & 0o077) throw failed(file, "its file system keeps no file modes, so other users could read it. Say another place with --token-file");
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
 * Makes a file on Windows and writes to it. A new file takes the rights of its
 * folder there, and these may let others in, inside the user's profile too. Who
 * has a file open before it is closed to them goes on reading it. So the file
 * gets a list of its own in the call that makes it, and nobody can open it
 * until it is written. The list is read back first: FAT, for one, keeps none.
 *
 * The path and the token are lines of base64 on standard input: other
 * programs can see the arguments of a program. On standard output are the
 * words `made` and `written`, once that is so, `open` when others are in the
 * list or could come into it from the folder, or when there is no list to read,
 * and the number of any other error.
 * There is no cmdlet in it, as one needs a module, and Windows PowerShell looks
 * for those of PowerShell 7 when that has started this command.
 */
const MAKE = `$ErrorActionPreference = 'Stop'
$say = [Console]::Out
try {
  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
  $text = [Convert]::FromBase64String([Console]::In.ReadLine())
  # The user, the system and administrators.
  $only = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544'
  $rights = [Security.AccessControl.FileSecurity]::new()
  # P for nothing from the folder, and all rights for each of the three.
  $rights.SetSecurityDescriptorSddlForm('D:P(A;;FA;;;' + ($only -join ')(A;;FA;;;') + ')')
  $file = [IO.FileStream]::new($path, 'CreateNew', 'FullControl', 'None', 4096, 'None', $rights)
  try {
    $say.WriteLine('made')
    # This throws where the file system keeps no such lists.
    try { $list = $file.GetAccessControl() } catch { $say.WriteLine('open'); exit 1 }
    $closed = $list.AreAccessRulesProtected
    foreach ($rule in $list.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($only -notcontains $rule.IdentityReference.Value) { $closed = $false }
    }
    if (-not $closed) { $say.WriteLine('open'); exit 1 }
    $file.Write($text, 0, $text.Length)
    $file.Flush($true)
  } finally { $file.Dispose() }
  $say.WriteLine('written')
} catch {
  $say.WriteLine('0x{0:X8}' -f $_.Exception.GetBaseException().HResult)
  exit 1
}`;

/** Windows PowerShell is a part of Windows. By its full path, so that no other program of that name runs. */
const powershell = (): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function writeOnWindows(file: TokenFile, token: string): void {
  // That would be a stream of another file, which has the rights of that file.
  if (basename(file.path).includes(":")) throw failed(file, "a file name cannot have a colon");
  const unusable = (why: string) => failed(file, `Windows PowerShell, which makes it, cannot be used here (${why})`);
  // In this form Windows changes nothing in the path, such as a dot at its end.
  const lines = [toNamespacedPath(file.path), `${token}\n`].map((line) => `${Buffer.from(line).toString("base64")}\n`);
  let ran: Bun.SyncSubprocess<"pipe", "ignore">;
  try {
    ran = Bun.spawnSync([powershell(), "-NoProfile", "-NonInteractive", "-Command", MAKE], { stdin: Buffer.from(lines.join("")), stdout: "pipe", stderr: "ignore", windowsHide: true });
  } catch (e) {
    throw unusable(errorCode(e) ?? reason(e));
  }
  const said = ran.stdout.toString().trim().split(/\r?\n/);
  if (ran.exitCode === 0 && said.at(-1) === "written") return;
  // Only then is what is there now the file of this command.
  if (said[0] === "made") removeToken(file);
  if (said.at(-1) === "open") throw failed(file, "Windows does not say that it is closed to other users. Its file system may keep no access lists. Say another place with --token-file");
  const error = said.find((line) => line.startsWith("0x"));
  throw error === undefined ? unusable(`it ended with ${ran.exitCode}`) : failed(file, `Windows error ${error}${error === "0x80070005" ? ", access is denied" : ""}`);
}
