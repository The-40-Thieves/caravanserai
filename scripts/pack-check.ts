// Check the publishable packages as a consumer sees them (THE-2023).
//
//   bun scripts/pack-check.ts
//
// Builds the packages (scripts/pack.ts), packs each into a tarball, installs
// the tarballs into a scratch project, type-checks a consumer under
// TypeScript's `nodenext` resolution, and runs a board end to end on the
// installed packages: create a board, send a message, read it from the inbox
// and verify the receipt chain. Needs the release wasm build and network
// access (or a warm cache) for the third-party dependencies.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PACKAGES, STD_NOTICES, pack, publishedName, stdNoticesPath } from "./pack";

const ROOT = resolve(import.meta.dir, "..");

function run(cmd: string[], cwd: string): void {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed with exit code ${r.exitCode}`);
}

const CONSUMER = `import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardHost } from "@the-40-thieves/caravanserai-core/host";
import { wasmUrl } from "@the-40-thieves/caravanserai-core/wasm";
import { canonicalize } from "@the-40-thieves/caravanserai-jcs";
import { standalonePolicy } from "@the-40-thieves/caravanserai-standalone/policy";
import { verifyChain } from "@the-40-thieves/caravanserai-conformance/verify";

const dir = mkdtempSync(join(tmpdir(), "cvs-pack-board-"));
const host = await BoardHost.start({
  dir,
  wasm: readFileSync(wasmUrl),
  policy: () => standalonePolicy({ edges: [{ subject: "alice", action: "send:message", resource: "bob" }] }),
});
try {
  const { board, key } = await host.create();
  const sent = (await host.send("alice", {
    v: 1,
    board,
    message_id: "m1",
    kind: "message",
    recipient: "bob",
    payload: { text: "hi" },
  })) as { ok?: { receipt: string } };
  if (!sent.ok) throw new Error(\`send refused: \${JSON.stringify(sent)}\`);
  const inbox = (await host.inbox(board, "bob")) as { ok?: { items: unknown[] } };
  if (inbox.ok?.items.length !== 1) throw new Error(\`inbox: \${JSON.stringify(inbox)}\`);
  const verdict = await verifyChain([sent.ok.receipt], key);
  if (!verdict.ok) throw new Error(\`receipt chain: \${verdict.message}\`);
  console.log(\`ok: board \${board}, \${canonicalize({ seq: 1 })}\`);
} finally {
  await host.close();
  rmSync(dir, { recursive: true, force: true });
}
`;

const work = mkdtempSync(join(tmpdir(), "cvs-pack-check-"));
try {
  const dirs = pack(join(work, "npm"));
  const tarballs = join(work, "tgz");
  mkdirSync(tarballs);
  for (const pkg of PACKAGES) run(["bun", "pm", "pack", "--quiet", "--destination", tarballs], dirs[pkg] as string);
  const files = readdirSync(tarballs);
  const deps: Record<string, string> = {};
  for (const pkg of PACKAGES) {
    const file = files.find((f) => f.startsWith(`the-40-thieves-caravanserai-${pkg}-`));
    if (file === undefined) throw new Error(`no tarball for ${pkg} in ${files.join(", ")}`);
    deps[publishedName(pkg)] = `file:${join(tarballs, file).replaceAll("\\", "/")}`;
  }

  const app = join(work, "app");
  mkdirSync(app);
  // The tarballs depend on each other by version, which no registry has yet:
  // the overrides point every one of them at its tarball.
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "pack-check", private: true, type: "module", dependencies: deps, overrides: deps }, null, 2),
  );
  writeFileSync(join(app, "check.ts"), CONSUMER);
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          lib: ["ES2022"],
          types: ["bun"],
          typeRoots: [join(ROOT, "node_modules/@types").replaceAll("\\", "/")],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
        },
        include: ["check.ts"],
      },
      null,
      2,
    ),
  );
  run(["bun", "install", "--ignore-scripts"], app);
  for (const pkg of PACKAGES) {
    const installed = join(app, "node_modules", publishedName(pkg));
    const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
    if (manifest.license !== "Apache-2.0") throw new Error(`${pkg}: incorrect license metadata`);
    for (const file of ["LICENSE", "NOTICE"]) {
      if (!readFileSync(join(installed, file)).equals(readFileSync(join(ROOT, file)))) {
        throw new Error(`${pkg}: inconsistent ${file}`);
      }
    }
  }
  const notices = "THIRD-PARTY-NOTICES.txt";
  const bundled = readFileSync(join(app, "node_modules", publishedName("core"), notices));
  if (!bundled.equals(readFileSync(join(ROOT, "packages", "core", notices)))) {
    throw new Error("core: inconsistent WASM notices");
  }
  const std = readFileSync(join(app, "node_modules", publishedName("core"), STD_NOTICES));
  if (!std.equals(readFileSync(stdNoticesPath()))) throw new Error("core: inconsistent Rust standard library notices");
  // The crates std itself links into the wasm build: its allocator and its maps.
  for (const crate of ["dlmalloc", "hashbrown"]) {
    if (!std.includes(`${crate}-`)) throw new Error(`core: the Rust standard library notices do not cover ${crate}`);
  }
  run([join(ROOT, "node_modules/.bin/tsc"), "-p", "tsconfig.json"], app);
  run(["bun", "check.ts"], app);
  console.log("pack-check: the packed packages install, type-check and run a board");
} finally {
  rmSync(work, { recursive: true, force: true });
}
