import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLegalFiles, publishedManifest } from "./pack";

const source = { name: "@caravanserai/core", version: "0.1.0", exports: "./src/index.ts" };

test("publish the declared workspace license", () => {
  expect(publishedManifest("core", { ...source, license: "Apache-2.0" }, {}).license).toBe("Apache-2.0");
});

test("do not manufacture or silently change missing or inconsistent license metadata", () => {
  expect(() => publishedManifest("core", source, {})).toThrow("license metadata");
  expect(() => publishedManifest("core", { ...source, license: "MIT" }, {})).toThrow("license metadata");
});

test("a package holds the root LICENSE and NOTICE unchanged", () => {
  const work = mkdtempSync(join(tmpdir(), "cvs-legal-"));
  try {
    const root = join(work, "root");
    const dir = join(work, "pkg");
    for (const d of [root, dir]) {
      mkdirSync(d);
      for (const file of ["LICENSE", "NOTICE"]) writeFileSync(join(d, file), `${file} text\n`);
    }
    expect(() => checkLegalFiles("core", dir, root)).not.toThrow();
    for (const file of ["LICENSE", "NOTICE"]) {
      writeFileSync(join(dir, file), "changed\n");
      expect(() => checkLegalFiles("core", dir, root)).toThrow(`core: inconsistent ${file}`);
      rmSync(join(dir, file));
      expect(() => checkLegalFiles("core", dir, root)).toThrow(`core: missing ${file}`);
      writeFileSync(join(dir, file), `${file} text\n`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
