// Build the publishable board packages (THE-2023, design/0004 section 1).
//
//   bun scripts/pack.ts [outDir] [--version <version>] [--tarballs <dir>]
//
// Writes one npm package directory per workspace package to `outDir`
// (default `dist/npm`): compiled JavaScript and type declarations, one file
// per source file, a package.json with the published name, and for core the
// release wasm build. Nothing under `packages/` changes: the workspace names
// `@caravanserai/*` become `@the-40-thieves/caravanserai-*` here.
// `--version` is for a release: it refuses to build unless every package is at
// that version and no README says that its package is not on npm yet.
// `--tarballs` also packs each package into `dir`, as npm publishes it.
//
// Needs the release wasm build first:
//   cargo build --locked -p caravanserai-core-wasm --target wasm32-unknown-unknown --release

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const WASM_NAME = "caravanserai_core_wasm.wasm";
const WASM = join(ROOT, "target/wasm32-unknown-unknown/release", WASM_NAME);

/** The Rust standard library's notices, as published in core. */
export const STD_NOTICES = "RUST-STD-NOTICES.html";

/**
 * The notices the pinned Rust toolchain ships for its standard library,
 * which is linked into the wasm build but is not in Cargo.lock. Taken from
 * the toolchain rather than committed, so they follow its version.
 */
export function stdNoticesPath(): string {
  const r = Bun.spawnSync(["rustc", "--print", "sysroot"], { cwd: ROOT, stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`rustc --print sysroot failed with exit code ${r.exitCode}`);
  const path = join(r.stdout.toString().trim(), "share/doc/rust/COPYRIGHT-library.html");
  if (!existsSync(path)) throw new Error(`the Rust toolchain has no standard library notices at ${path}`);
  return path;
}

/** The repository's own legal files, copied from the root into every package. */
const LEGAL_FILES = ["LICENSE", "NOTICE"] as const;

/** Throw unless the package at `dir` holds the same legal files as `root`. */
export function checkLegalFiles(pkg: string, dir: string, root = ROOT): void {
  for (const file of LEGAL_FILES) {
    const packed = join(dir, file);
    if (!existsSync(packed)) throw new Error(`${pkg}: missing ${file}`);
    if (!readFileSync(packed).equals(readFileSync(join(root, file)))) throw new Error(`${pkg}: inconsistent ${file}`);
  }
}

const SHEBANG = "#!/usr/bin/env node";

/** Throw unless the file of every command (`bin`) of the package at `dir` says that Node runs it. */
export function checkCommands(pkg: string, dir: string, bin: Record<string, string>): void {
  for (const file of Object.values(bin)) {
    if (!readFileSync(join(dir, file), "utf8").startsWith(`${SHEBANG}\n`)) throw new Error(`${pkg}: ${file} does not begin with ${SHEBANG}`);
  }
}

/** The packages published, in dependency order. */
export const PACKAGES = ["jcs", "core", "standalone", "conformance"] as const;

/** The published name of a workspace package. */
export function publishedName(pkg: string): string {
  return `@the-40-thieves/caravanserai-${pkg}`;
}

const WORKSPACE = new RegExp(`(["'])@caravanserai/(${PACKAGES.join("|")})(/[^"']*)?\\1`, "g");
const RELATIVE = /((?:from|import)\s*(?:\(\s*)?)(["'])(\.\.?\/[^"']+)\2/g;

/**
 * Rewrite the module specifiers in emitted JavaScript or declarations: a
 * relative one without an extension gets `.js`, so Node's ESM resolver and
 * TypeScript's `node16` resolution find it; a workspace name becomes its
 * published name.
 */
export function rewriteSpecifiers(text: string): string {
  return text
    .replace(RELATIVE, (_m, lead: string, q: string, spec: string) => {
      const withExt = /\.(?:js|json|wasm)$/.test(spec) ? spec : `${spec}.js`;
      return `${lead}${q}${withExt}${q}`;
    })
    .replace(WORKSPACE, (_m, q: string, pkg: string, sub = "") => `${q}${publishedName(pkg)}${sub}${q}`);
}

/** A source export path (`./src/board.ts`) as its compiled pair. */
function compiled(path: string): { types: string; default: string } {
  const base = path.replace(/^\.\/src\//, "./").replace(/\.ts$/, "");
  return { types: `${base}.d.ts`, default: `${base}.js` };
}

type Manifest = {
  name: string;
  version: string;
  description?: string;
  license?: string;
  exports: string | Record<string, string>;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
};

function readManifest(pkg: string): Manifest {
  return JSON.parse(readFileSync(join(ROOT, "packages", pkg, "package.json"), "utf8")) as Manifest;
}

/** The published package.json for a workspace package. */
export function publishedManifest(pkg: string, source: Manifest, versions: Record<string, string>): Record<string, unknown> {
  const exportsMap: Record<string, unknown> = {};
  const entries = typeof source.exports === "string" ? { ".": source.exports } : source.exports;
  for (const [key, path] of Object.entries(entries)) exportsMap[key] = compiled(path);
  const dependencies: Record<string, string> = {};
  for (const [name, range] of Object.entries(source.dependencies ?? {})) {
    const sibling = name.startsWith("@caravanserai/") ? name.slice("@caravanserai/".length) : undefined;
    if (sibling !== undefined) {
      const version = versions[sibling];
      if (version === undefined) throw new Error(`${pkg} depends on ${name}, which is not published`);
      dependencies[publishedName(sibling)] = version;
    } else {
      if (range.startsWith("workspace:")) throw new Error(`${pkg}: ${name} is a workspace dependency`);
      dependencies[name] = range;
    }
  }
  if (source.license !== "Apache-2.0") throw new Error(`${pkg}: expected Apache-2.0 license metadata`);
  const manifest: Record<string, unknown> = {
    name: publishedName(pkg),
    version: source.version,
    description: source.description,
    license: source.license,
    type: "module",
    repository: { type: "git", url: "git+https://github.com/The-40-Thieves/caravanserai.git", directory: `packages/${pkg}` },
    exports: exportsMap,
    // Without the "./": npm warns about it when it publishes.
    ...(source.bin && { bin: Object.fromEntries(Object.entries(source.bin).map(([name, path]) => [name, compiled(path).default.slice(2)])) }),
    dependencies,
    publishConfig: { access: "public", provenance: true },
  };
  if (pkg === "core" || pkg === "conformance") {
    // The host runs on Bun (bun:sqlite, Bun.serve), and the suite on bun:test.
    // Before 1.4.4, values() of a statement without result columns (an INSERT, say) is null, not [].
    // The conformance command runs on Node too.
    manifest.engines = { ...(pkg === "conformance" && { node: ">=22.19" }), bun: ">=1.4.4" };
    manifest.peerDependencies = { "@types/bun": "*" };
    manifest.peerDependenciesMeta = { "@types/bun": { optional: true } };
  }
  return manifest;
}

const JSON_IMPORT = /(["'])(\.\.?\/[^"']+\.json)\1/g;

/**
 * Bring the JSON files a module imports from outside its package (the spec's
 * schemas) into the package, as `schemas/<name>.json.js` modules exporting
 * the parsed value, and point the import at them. A module is used rather
 * than the JSON file, so Node needs no import attribute to load it.
 */
function vendorJson(text: string, sourceFile: string, srcDir: string, target: string, pkgDir: string): string {
  return text.replace(JSON_IMPORT, (match, q: string, spec: string) => {
    const file = resolve(dirname(sourceFile), spec);
    if (!relative(srcDir, file).startsWith("..")) return match;
    const name = `${file.split(/[\\/]/).pop()}.js`;
    const vendored = join(pkgDir, "schemas", name);
    if (!existsSync(vendored)) {
      mkdirSync(dirname(vendored), { recursive: true });
      writeFileSync(vendored, `export default ${JSON.stringify(JSON.parse(readFileSync(file, "utf8")))};\n`);
      writeFileSync(vendored.replace(/\.js$/, ".d.ts"), "declare const value: Record<string, unknown>;\nexport default value;\n");
    }
    let rel = relative(dirname(target), vendored).replaceAll("\\", "/");
    if (!rel.startsWith(".")) rel = `./${rel}`;
    return `${q}${rel}${q}`;
  });
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** Build every package into `outDir`. Returns each package's directory. */
export function pack(outDir: string): Record<string, string> {
  if (!existsSync(WASM)) {
    throw new Error(`the release wasm build is missing at ${WASM}: run cargo build --locked -p caravanserai-core-wasm --target wasm32-unknown-unknown --release`);
  }
  const tscOut = join(outDir, ".tsc");
  rmSync(outDir, { recursive: true, force: true });
  const tsc = Bun.spawnSync(["bunx", "tsc", "-p", join(ROOT, "tsconfig.pack.json"), "--outDir", tscOut], {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (tsc.exitCode !== 0) throw new Error(`tsc failed with exit code ${tsc.exitCode}`);

  const versions = Object.fromEntries(PACKAGES.map((pkg) => [pkg, readManifest(pkg).version]));
  const dirs: Record<string, string> = {};
  for (const pkg of PACKAGES) {
    const source = readManifest(pkg);
    const dir = join(outDir, pkg);
    const emitted = join(tscOut, pkg, "src");
    const srcDir = join(ROOT, "packages", pkg, "src");
    for (const file of walk(emitted)) {
      const rel = relative(emitted, file);
      const target = join(dir, rel);
      const sourceFile = join(srcDir, rel.replace(/(\.d)?\.js$|\.d\.ts$/, ".ts"));
      mkdirSync(dirname(target), { recursive: true });
      const text = vendorJson(readFileSync(file, "utf8"), sourceFile, srcDir, target, dir);
      writeFileSync(target, rewriteSpecifiers(text));
    }
    const manifest = publishedManifest(pkg, source, versions);
    checkCommands(pkg, dir, (manifest.bin as Record<string, string> | undefined) ?? {});
    if (pkg === "core") {
      copyFileSync(WASM, join(dir, WASM_NAME));
      writeFileSync(join(dir, "wasm.js"), `/** The release build of the board core, for HostOptions.wasm (read it, or pass the URL to fetch). */\nexport const wasmUrl = new URL("./${WASM_NAME}", import.meta.url);\n`);
      writeFileSync(join(dir, "wasm.d.ts"), "/** The release build of the board core, for HostOptions.wasm (read it, or pass the URL to fetch). */\nexport declare const wasmUrl: URL;\n");
      const exportsMap = manifest.exports as Record<string, unknown>;
      const notices = "THIRD-PARTY-NOTICES.txt";
      copyFileSync(join(ROOT, "packages", pkg, notices), join(dir, notices));
      copyFileSync(stdNoticesPath(), join(dir, STD_NOTICES));
      exportsMap["./wasm"] = { types: "./wasm.d.ts", default: "./wasm.js" };
      exportsMap[`./${WASM_NAME}`] = `./${WASM_NAME}`;
    }
    writeFileSync(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    for (const file of LEGAL_FILES) copyFileSync(join(ROOT, file), join(dir, file));
    const readme = join(ROOT, "packages", pkg, "README.md");
    if (existsSync(readme)) copyFileSync(readme, join(dir, "README.md"));
    dirs[pkg] = dir;
  }
  rmSync(tscOut, { recursive: true, force: true });
  return dirs;
}

/** The file name `bun pm pack` gives a package's tarball. */
export function tarballName(pkg: string): string {
  return `${publishedName(pkg).slice(1).replace("/", "-")}-${readManifest(pkg).version}.tgz`;
}

/** Pack built package directories (from `pack`) into tarballs in `outDir`, emptied first. */
export function packTarballs(dirs: Record<string, string>, outDir: string): void {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const pkg of PACKAGES) {
    const r = Bun.spawnSync(["bun", "pm", "pack", "--quiet", "--destination", outDir], { cwd: dirs[pkg], stdout: "inherit", stderr: "inherit" });
    if (r.exitCode !== 0) throw new Error(`${pkg}: bun pm pack failed with exit code ${r.exitCode}`);
  }
}

/** Each package's tarball in `dir`, which must hold one per package at its version and nothing else. */
export function findTarballs(dir: string): Record<string, string> {
  const expected = Object.fromEntries(PACKAGES.map((pkg) => [pkg, tarballName(pkg)]));
  const found = readdirSync(dir);
  const wanted = Object.values(expected);
  if (found.length !== wanted.length || !wanted.every((name) => found.includes(name))) throw new Error(`expected ${wanted.join(", ")} in ${dir}, found ${found.join(", ") || "nothing"}`);
  return Object.fromEntries(PACKAGES.map((pkg) => [pkg, join(dir, expected[pkg]!)]));
}

/** Throw unless every package is at `version` (a release tag names one version for all). */
export function checkVersion(version: string): void {
  const off = PACKAGES.filter((pkg) => readManifest(pkg).version !== version);
  if (off.length > 0) {
    throw new Error(`the tag says ${version}, but ${off.map((pkg) => `${pkg} is ${readManifest(pkg).version}`).join(", ")}`);
  }
}

/** Throw if the README of a package still says that it is not on npm: that page is published with it. */
export function checkReadmes(root = ROOT): void {
  for (const pkg of PACKAGES) {
    const readme = join(root, "packages", pkg, "README.md");
    if (existsSync(readme) && /not on npm yet/.test(readFileSync(readme, "utf8").replace(/\s+/g, " "))) throw new Error(`${pkg}: README.md says that the package is not on npm yet`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--version");
  if (at !== -1) {
    const version = args[at + 1];
    if (version === undefined || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("--version needs a semver version");
    checkVersion(version);
    checkReadmes();
    args.splice(at, 2);
  }
  const t = args.indexOf("--tarballs");
  let tarballs: string | undefined;
  if (t !== -1) {
    if (args[t + 1] === undefined) throw new Error("--tarballs needs a directory");
    tarballs = resolve(args[t + 1]!);
    args.splice(t, 2);
  }
  const out = resolve(args[0] ?? join(ROOT, "dist/npm"));
  const dirs = pack(out);
  if (tarballs !== undefined) packTarballs(dirs, tarballs);
  for (const [pkg, dir] of Object.entries(dirs)) console.log(`${publishedName(pkg)}: ${relative(process.cwd(), dir)}`);
}
