// Preloaded into the command by a test (see run.ts), to make calls that change
// a file fail as they do on a full disk. FAIL_FS names them, with commas in
// between: `write 2` is the second file written, which is created and stays
// empty, `mkdir 1` the first directory made, `rename 1` the first file renamed
// and `rm 1` the first one removed. `kill 1` ends the program at the first rename.
// At `busy 1` another program has the file open, and has written to it. `late 1`
// is renamed and fails all the same, as on a network that lost the answer.
// `spawn 1` is the first program started, which then fails, `skip 1` the first
// one that is not run and says all the same that it went well, and `modes 1` the
// first open file that says other users can read it, whatever was asked, and
// `owner 1` the first one that says it belongs to another user.
//
// On Windows a program makes the token file. `none 1` is the first one that is
// not there, and `policy 1` the first one that a policy of the machine keeps
// from nearly all it does. The others change its script. With `raced 1` another
// program makes a file of that name just before it does. Once the file is there,
// with nothing in it, `everyone 1` lets everyone read it, `inherit 1` lets it
// have the rights of its folder too, `nolist 1` cannot read its rights, and
// `hold 1` waits for as long as there is a file of that name with `.hold` after
// it. `torn 1` fails after the token is in the file.

const fs = require("node:fs") as typeof import("node:fs");

const left = new Map(process.env.FAIL_FS!.split(",").map((one) => [one.split(" ")[0]!, Number(one.split(" ")[1])]));
/** Whether this one is to fail. */
function due(call: string): boolean {
  const n = left.get(call);
  if (n !== undefined) left.set(call, n - 1);
  return n === 1;
}
const full = (call: string) => Object.assign(new Error(`ENOSPC: no space left on device, ${call}`), { code: "ENOSPC" });

const { closeSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } = fs;
fs.writeFileSync = (file, data, options) => {
  if (!due("write")) return writeFileSync(file, data, options);
  if (typeof file !== "number") {
    const { flag = "w", mode } = (options ?? {}) as { flag?: string; mode?: number };
    closeSync(openSync(file as string, flag, mode));
  }
  throw full("write");
};
fs.mkdirSync = ((path, options) => {
  if (due("mkdir")) throw full("mkdir");
  return mkdirSync(path, options);
}) as typeof mkdirSync;
fs.renameSync = (from, to) => {
  // No catch and no finally runs after this.
  if (due("kill")) process.exit(137);
  if (due("rename")) throw full("rename");
  if (due("late")) {
    renameSync(from, to);
    throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
  }
  if (due("busy")) {
    writeFileSync(to, "mine");
    throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
  }
  renameSync(from, to);
};
fs.rmSync = (path, options) => {
  if (due("rm")) throw full("rm");
  rmSync(path, options);
};
fs.fstatSync = ((file: number) => {
  const stat = fstatSync(file);
  if (due("modes")) stat.mode |= 0o077;
  if (due("owner")) stat.uid += 1;
  return stat;
}) as typeof fstatSync;
const MADE = "$say.WriteLine('made')";
const FLUSHED = "$file.Flush($true)";
const RIGHTS = (change: string) => `${MADE}; $x = $file.GetAccessControl(); ${change}; $file.SetAccessControl($x)`;
/** For each failure in the script, what of it becomes what. */
const IN_SCRIPT: Record<string, [string, string]> = {
  policy: ["$ErrorActionPreference = 'Stop'", "$ErrorActionPreference = 'Stop'; $ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'"],
  raced: ["$file = [IO.", "[IO.File]::WriteAllText($path, 'mine'); $file = [IO."],
  everyone: [MADE, RIGHTS("$x.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'), 'Read', 'Allow'))")],
  inherit: [MADE, RIGHTS("$x.SetAccessRuleProtection($false, $false)")],
  nolist: ["$list = $file.GetAccessControl()", "throw 'no list'"],
  hold: [MADE, `${MADE}; while ([IO.File]::Exists($path + '.hold')) { [Threading.Thread]::Sleep(20) }`],
  torn: [FLUSHED, `${FLUSHED}; throw 'torn'`],
};
const { spawnSync } = Bun;
Bun.spawnSync = ((...args: Parameters<typeof spawnSync>) => {
  const command = args[0] as string[];
  if (due("none")) command[0] += ".none";
  for (const [failure, [from, to]] of Object.entries(IN_SCRIPT)) {
    if (!due(failure)) continue;
    const script = command.pop()!;
    if (!script.includes(from)) throw new Error(`there is no ${from} in the script`);
    command.push(script.replace(from, () => to));
  }
  if (due("skip")) return { exitCode: 0, stdout: Buffer.alloc(0) };
  return due("spawn") ? { ...spawnSync(...args), exitCode: 5 } : spawnSync(...args);
}) as typeof spawnSync;
