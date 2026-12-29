// Check the publishable packages as a consumer sees them (THE-2023).
//
//   bun scripts/pack-check.ts [tarballDir]
//
// Takes the tarballs in `tarballDir` as they are, or without it builds the
// packages (scripts/pack.ts) and packs each into a tarball. Installs the
// tarballs into a scratch project, type-checks a consumer under
// TypeScript's `nodenext` resolution, and runs a board end to end on the
// installed packages: create a board, send a message, read it from the inbox
// and verify the receipt chain. Then it serves another board and runs the
// installed conformance command against it, with Node and with Bun. This is
// the only test of that command on Node, so Node has to be here. Needs the
// release wasm build and network access (or a warm cache) for the third-party
// dependencies.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PACKAGES, STD_NOTICES, checkLegalFiles, findTarballs, pack, packTarballs, publishedName, stdNoticesPath } from "./pack";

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
import { type Report, type RunOptions, runLive } from "@the-40-thieves/caravanserai-conformance/live";
import { verifyChain } from "@the-40-thieves/caravanserai-conformance/verify";

const live: (options: RunOptions) => Promise<Report> = runLive;
if (typeof live !== "function") throw new Error("the ./live export has no runLive");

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

// JavaScript, as the MCP SDK's own declarations do not check without the DOM's.
const LIVE = `import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeHandler } from "@the-40-thieves/caravanserai-core/home";
import { BoardHost } from "@the-40-thieves/caravanserai-core/host";
import { mcpHandler } from "@the-40-thieves/caravanserai-core/mcp";
import { wakeHandler } from "@the-40-thieves/caravanserai-core/wake";
import { wasmUrl } from "@the-40-thieves/caravanserai-core/wasm";
import { standalonePolicy } from "@the-40-thieves/caravanserai-standalone/policy";

const NAME = "caravanserai-conformance";
const installed = join(import.meta.dir, "node_modules/@the-40-thieves", NAME);
const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
const main = join(installed, manifest.bin[NAME]);

async function run(...cmd) {
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 180_000, env: { ...process.env, ...proxied } });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

// A proxy that the environment names must not get a request to this machine, which has a token in it. Node 22.19 takes none from there, and later ones do.
let proxyCalls = 0;
const proxy = createServer((client) => {
  proxyCalls++;
  client.destroy();
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const at = \`http://127.0.0.1:\${proxy.address().port}\`;
const proxied = { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: at, http_proxy: at, NO_PROXY: "", no_proxy: "" };

const node = (await run("node", "-p", "process.versions.node")).out.trim();
if (!Bun.semver.satisfies(node, manifest.engines.node)) throw new Error(\`the package asks for Node \${manifest.engines.node}, and this is \${node}\`);
// As it is, and as the install has linked it.
for (const cmd of [["node", main], ["bun", main], [join(import.meta.dir, "node_modules/.bin", NAME)]]) {
  const { code, out, err } = await run(...cmd, "--help");
  if (code !== 0 || !out.includes(\`Usage: \${NAME} \`)) throw new Error(\`\${cmd.join(" ")} --help: exit code \${code}: \${err}\`);
}

// The policy that the package's own README asks for.
const policy = readFileSync(join(installed, "README.md"), "utf8").split("\`\`\`json board.json")[1]?.split("\`\`\`")[0];
if (policy === undefined) throw new Error("the README has no board.json");
const { edges } = JSON.parse(policy);

const locator = (board) => \`https://board.example/boards/\${board}\`;
const dir = mkdtempSync(join(tmpdir(), "cvs-pack-live-"));
const host = await BoardHost.start({ dir, wasm: readFileSync(wasmUrl), locator, policy: () => standalonePolicy({ edges }) });
const authenticate = (token) => /^pack-check-(cv-[a-z]+)$/.exec(token)?.[1];
const wake = wakeHandler({ host, authenticate });
const home = homeHandler(host);
const endpoints = new Map();
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  websocket: wake.websocket,
  async fetch(req, server) {
    const stream = await wake.fetch(req, server);
    if (stream !== undefined) return stream ?? undefined;
    return (await home(req)) ?? endpoints.get(new URL(req.url).pathname)?.(req) ?? new Response("not found", { status: 404 });
  },
});
// In front of it, a server that never answers when a wake stream is closed. Node waits for that answer.
const deaf = createServer((client) => {
  const board = connect(server.port, "127.0.0.1");
  for (const socket of [client, board]) socket.on("error", () => {});
  client.on("close", () => board.destroy());
  board.pipe(client);
  let wakes = false;
  client.on("data", (bytes) => {
    if (!wakes) board.write(bytes);
    // Node may ask for the stream on a connection that has had other calls.
    wakes ||= bytes.includes("/partyline/wake/");
  });
});
await new Promise((resolve) => deaf.listen(0, "127.0.0.1", resolve));

try {
  const tokens = join(dir, "tokens");
  mkdirSync(tokens);
  for (const role of ["lead", "worker", "reviewer", "outsider"]) writeFileSync(join(tokens, \`\${role}.token\`), \`pack-check-cv-\${role}\\n\`, { mode: 0o600 });
  for (const [runtime, port] of [["node", deaf.address().port], ["bun", server.port]]) {
    const { board, key } = await host.create();
    const path = \`/boards/\${board}/mcp\`;
    const ticket = \`caravanserai:1/\${board}?key=\${encodeURIComponent(key)}&home=\${encodeURIComponent(locator(board))}\`;
    endpoints.set(path, mcpHandler({ host, board, authenticate }));
    const { code, out, err } = await run(runtime, main, "--url", \`http://127.0.0.1:\${port}\${path}\`, "--test-board", board, "--ticket", ticket, "--tokens", tokens, "--json");
    if (code !== 0) throw new Error(\`the conformance command on \${runtime}: exit code \${code}: \${err}\${out}\`);
    const { counts, items, run: { ms }, written } = JSON.parse(out);
    // A wake stream that this runtime cannot open would only be "not offered".
    const absent = items.some((item) => item.checks.some((check) => check.kind === "not_offered"));
    if (proxyCalls > 0) throw new Error(\`the conformance command on \${runtime} went to the proxy of the environment\`);
    if (counts.passed !== 12 || counts.failed !== 0 || absent) throw new Error(\`the conformance command on \${runtime}: \${out}\`);
    console.log(\`ok: conformance command on \${runtime}, \${counts.passed} passed, \${written.receipts} receipts, \${Math.round(ms / 1000)} s\`);
  }
} finally {
  proxy.close();
  deaf.close();
  server.stop(true);
  await host.close();
  rmSync(dir, { recursive: true, force: true });
}
`;

const work = mkdtempSync(join(tmpdir(), "cvs-pack-check-"));
try {
  const given = process.argv[2];
  const tarballs = given === undefined ? join(work, "tgz") : resolve(given);
  if (given === undefined) packTarballs(pack(join(work, "npm")), tarballs);
  const deps: Record<string, string> = {};
  for (const [pkg, file] of Object.entries(findTarballs(tarballs))) deps[publishedName(pkg)] = `file:${file.replaceAll("\\", "/")}`;

  const app = join(work, "app");
  mkdirSync(app);
  // The tarballs depend on each other by version, which no registry has yet:
  // the overrides point every one of them at its tarball.
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "pack-check", private: true, type: "module", dependencies: deps, overrides: deps }, null, 2),
  );
  writeFileSync(join(app, "check.ts"), CONSUMER);
  writeFileSync(join(app, "live.js"), LIVE);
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
    const { version } = JSON.parse(readFileSync(join(ROOT, "packages", pkg, "package.json"), "utf8"));
    if (manifest.name !== publishedName(pkg) || manifest.version !== version) {
      throw new Error(`${pkg}: the tarball holds ${manifest.name}@${manifest.version}`);
    }
    if (manifest.license !== "Apache-2.0") throw new Error(`${pkg}: incorrect license metadata`);
    checkLegalFiles(pkg, installed);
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
  run(["bun", "live.js"], app);
  console.log("pack-check: the packed packages install, type-check, run a board and test one");
} finally {
  rmSync(work, { recursive: true, force: true });
}
