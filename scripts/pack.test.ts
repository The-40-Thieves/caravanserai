import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGES, checkCommands, checkLegalFiles, checkReadmes, findTarballs, publishedManifest, tarballName } from "./pack";

const source = { name: "@caravanserai/core", version: "0.1.0", exports: "./src/index.ts" };

test("publish the declared workspace license", () => {
  expect(publishedManifest("core", { ...source, license: "Apache-2.0" }, {}).license).toBe("Apache-2.0");
});

test("do not manufacture or silently change missing or inconsistent license metadata", () => {
  expect(() => publishedManifest("core", source, {})).toThrow("license metadata");
  expect(() => publishedManifest("core", { ...source, license: "MIT" }, {})).toThrow("license metadata");
});

test("the command line package is not published yet", async () => {
  expect(PACKAGES as readonly string[]).not.toContain("cli");
  expect(await Bun.file(new URL("../packages/cli/package.json", import.meta.url)).json()).toMatchObject({ private: true });
  expect((await Bun.file(new URL("../tsconfig.pack.json", import.meta.url)).json()).include).not.toContain("packages/cli/src");
});

test("the conformance package has its command, and the others have none", () => {
  const versions = Object.fromEntries(PACKAGES.map((pkg) => [pkg, "0.1.0"]));
  const bins = PACKAGES.map((pkg) => [pkg, publishedManifest(pkg, JSON.parse(readFileSync(new URL(`../packages/${pkg}/package.json`, import.meta.url), "utf8")), versions).bin]);
  expect(Object.fromEntries(bins)).toEqual({ jcs: undefined, core: undefined, standalone: undefined, conformance: { "caravanserai-conformance": "main.js" } });
});

test("a command that does not name Node is not packed", () => {
  const dir = mkdtempSync(join(tmpdir(), "cvs-command-"));
  try {
    writeFileSync(join(dir, "main.js"), "#!/usr/bin/env node\nrun();\n");
    expect(() => checkCommands("conformance", dir, { run: "main.js" })).not.toThrow();
    writeFileSync(join(dir, "main.js"), "run();\n");
    expect(() => checkCommands("conformance", dir, { run: "main.js" })).toThrow("conformance: main.js does not begin with #!/usr/bin/env node");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a release does not publish a README that says the package is not on npm", () => {
  const root = mkdtempSync(join(tmpdir(), "cvs-readme-"));
  try {
    mkdirSync(join(root, "packages/conformance"), { recursive: true });
    const readme = join(root, "packages/conformance/README.md");
    // Not every package has one.
    expect(() => checkReadmes(root)).not.toThrow();
    writeFileSync(readme, "Run it with npx.\n");
    expect(() => checkReadmes(root)).not.toThrow();
    writeFileSync(readme, "The package is not on\nnpm yet.\n");
    expect(() => checkReadmes(root)).toThrow("conformance: README.md says that the package is not on npm yet");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test("a tarball directory holds one tarball per package at its version and nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "cvs-tarballs-"));
  try {
    for (const pkg of PACKAGES) writeFileSync(join(dir, tarballName(pkg)), pkg);
    expect(tarballName("core")).toMatch(/^the-40-thieves-caravanserai-core-\d+\.\d+\.\d+.*\.tgz$/);
    expect(findTarballs(dir).core).toBe(join(dir, tarballName("core")));
    const extra = join(dir, "the-40-thieves-caravanserai-core-0.0.1.tgz");
    writeFileSync(extra, "another version");
    expect(() => findTarballs(dir)).toThrow("core-0.0.1.tgz");
    rmSync(extra);
    rmSync(join(dir, tarballName("jcs")));
    expect(() => findTarballs(dir)).toThrow(tarballName("jcs"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
