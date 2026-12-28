// Preloaded into the command by a test (see run.ts), to make calls that change
// a file fail as they do on a full disk. FAIL_FS names them, with commas in
// between: `write 2` is the second file written, which is created and stays
// empty, `mkdir 1` the first directory made, `rename 1` the first file renamed
// and `rm 1` the first one removed. `kill 1` ends the program at the first rename.
// `spawn 1` is the first program started, which then fails, `skip 1` the first
// one that is not run and says all the same that it went well, and `modes 1` the
// first open file that says other users can read it, whatever was asked.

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
  renameSync(from, to);
};
fs.rmSync = (path, options) => {
  if (due("rm")) throw full("rm");
  rmSync(path, options);
};
fs.fstatSync = ((file: number) => {
  const stat = fstatSync(file);
  if (due("modes")) stat.mode |= 0o077;
  return stat;
}) as typeof fstatSync;
const { spawnSync } = Bun;
Bun.spawnSync = ((...args: Parameters<typeof spawnSync>) => {
  if (due("skip")) return { exitCode: 0, stdout: Buffer.alloc(0) };
  return due("spawn") ? { ...spawnSync(...args), exitCode: 5 } : spawnSync(...args);
}) as typeof spawnSync;
