// The live command runs on Node and Bun without a test runner.

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import manifest from "../../package.json";
import { SUITE_VERSION } from "../../src/version";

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
