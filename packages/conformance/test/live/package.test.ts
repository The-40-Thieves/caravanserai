// The live command runs on Node and Bun without a test runner, and its README
// says what it does.

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import manifest from "../../package.json";
import { OPTIONS } from "../../src/live/args";
import { GAPS, RECEIPTS, SECONDS } from "../../src/live/items";
import { KIND } from "../../src/live/report";
import { liveEdges } from "../../src/live/setup";
import { SUITE_VERSION } from "../../src/version";
import { policyEdges, README, section } from "./readme";

const SRC = join(import.meta.dir, "../../src");

/** Every file that `from` loads, and every other module by name. Imports of types are gone at run time, so they do not count. */
function walk(from: string, files = new Set<string>(), modules = new Set<string>()) {
  if (files.has(from) || from.endsWith(".json")) return { files, modules };
  files.add(from);
  for (const { path } of new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(from, "utf8").replace(/^#!.*/, ""))) {
    if (!path.startsWith(".")) modules.add(path);
    else walk([`${path}.ts`, path].map((p) => join(dirname(from), p)).find((p) => existsSync(p))!, files, modules);
  }
  return { files, modules };
}

test("nothing the command imports needs a test runner or Bun", () => {
  const { files, modules } = walk(join(SRC, "main.ts"));
  const names = [...files].map((f) => relative(SRC, f).replaceAll("\\", "/"));
  // The walk has found the parts.
  for (const name of ["main.ts", "verify.ts", "live/run.ts", "live/checks/identity.ts"]) expect(names).toContain(name);
  expect(names.filter((n) => n === "suite.ts" || n === "driver.ts" || n.startsWith("cases/"))).toEqual([]);
  expect([...modules].filter((m) => !/^(node:(?!test)|@caravanserai\/jcs$|@modelcontextprotocol\/sdk\/)/.test(m))).toEqual([]);
  for (const file of files) expect([file, /\bBun\.\w/.test(readFileSync(file, "utf8"))]).toEqual([file, false]);
});

test("SUITE_VERSION is the package's version", () => {
  expect(SUITE_VERSION).toBe(manifest.version);
});

test("the board.json in the README is liveEdges()", () => {
  expect(policyEdges()).toEqual(liveEdges({ lead: "cv-lead", worker: "cv-worker", reviewer: "cv-reviewer" }));
  expect(README).toContain(`exactly the ${policyEdges().length} edges`);
});

test("every option in the README is one the command takes, and the other way round", () => {
  const shown = [...section("Options").matchAll(/^\| `(--.*?)` \|/gm)].map((m) => m[1]);
  expect(shown).toEqual(Object.entries(OPTIONS).map(([name, { value }]) => `--${name}${value === undefined ? "" : ` <${value}>`}`));
});

test("the README names every token file and every variable", () => {
  const names = (text: string, name: RegExp) => [...new Set(text.match(name))].sort();
  const code = readFileSync(join(SRC, "live/secrets.ts"), "utf8");
  for (const name of [/\b[a-z-]+\.token\b/g, /\bCARAVANSERAI_\w+/g]) {
    expect(names(code, name)).toHaveLength(7);
    expect(names(README, name)).toEqual(names(code, name));
  }
});

test("the README has every part that is not checked, and every reason", () => {
  const ids = [...section("What it cannot check").matchAll(/`(\d+\.[a-z-]+)`/g)].map((m) => m[1]!);
  expect(ids.sort()).toEqual(GAPS.map((g) => g.id).sort());
  const reasons = [...section("Read the result").matchAll(/^\| ([a-z ]+) \| `([a-z_]+)` \|/gm)].map(([, text, kind]) => [kind, text]);
  expect(Object.fromEntries(reasons)).toEqual(KIND);
});

test("the README says how much a run writes and how long it takes, as the command does", () => {
  expect(README.match(/about \d+ receipts/g)).toEqual([`about ${RECEIPTS} receipts`]);
  expect([...new Set(README.match(/about \d+ seconds/g))]).toEqual([`about ${SECONDS} seconds`]);
});
