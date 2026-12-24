// Run by import-crash.test.ts in a child process: import a board into `dir`,
// and exit at `point` as a crash would, with no clean-up.
//
//   bun import-crash.ts <dir> <wasm> <input.json> <point>

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunBoard } from "../../src/bun";
import { BoardHost, fileKeys, type KeyStore } from "../../src/host";

const [dir, wasm, input, point] = process.argv.slice(2) as [string, string, string, string];
const { board, exportText, locator, sealedSeed } = JSON.parse(readFileSync(input, "utf8")) as Record<string, string>;
const die = (at: string) => {
  if (at === point) process.exit(9);
};

const files = fileKeys(dir);
const keys: KeyStore = {
  ...files,
  create(id, seed) {
    die("before key");
    if (point === "partial key") writeFileSync(join(dir, `${id}.key`), "");
    die("partial key");
    files.create(id, seed);
    die("after key");
  },
};
const original = BunBoard.prototype.importBoard;
BunBoard.prototype.importBoard = function (text, at) {
  die("before commit");
  const res = original.call(this, text, at);
  die("after commit");
  return res;
};

const host = await BoardHost.start({
  dir,
  wasm: readFileSync(wasm),
  locator: () => locator!,
  keys,
  policy: () => ({ now: () => Date.now(), edge: () => true, admit: () => undefined, approve: () => ({ approval: "allow" }) }),
});
await host.import(board!, exportText!, locator!, sealedSeed);
console.log("imported");
process.exit(0);
