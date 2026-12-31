// The release workflow (.github/workflows/release-packages.yml): which job
// may run repository code, which may hold the npm token, and what the
// publish step does with packages that are already on npm.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parse } from "yaml";
import { PACKAGES, publishedManifest, publishedName } from "./pack";

type Step = { name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { strategy?: unknown; "runs-on"?: string; uses?: string; needs?: string[]; environment?: string; permissions?: Record<string, string>; steps?: Step[] };

const workflow = (name: string) => parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));
const release = workflow("release-packages.yml");
const { test: ci, build, publish } = release.jobs as Record<string, Job>;
const named = (job: Job, name: string) => job.steps!.findIndex((s) => s.name === name);

test("the jobs that run repository code hold no secret and a read-only token", () => {
  expect(release.permissions).toEqual({ contents: "read" });
  for (const job of [ci!, build!]) {
    expect(job.permissions).toBeUndefined();
    expect(job.environment).toBeUndefined();
    expect(JSON.stringify(job)).not.toContain("secrets");
  }
  // The same jobs a pull request runs.
  expect(ci!.uses).toBe("./.github/workflows/canonical-json.yml");
  expect(workflow("canonical-json.yml").on).toHaveProperty("workflow_call");
});

test("the tests run on all three systems, and a failure on any of them fails the run", () => {
  const { on, jobs } = workflow("canonical-json.yml");
  // No filter: a check that `main` requires has to run for every pull request.
  expect(on.pull_request).toBeNull();
  expect(Object.keys(jobs)).toEqual(["rust", "typescript"]);
  for (const job of Object.values<Job>(jobs)) {
    expect(job.strategy).toEqual({ "fail-fast": false, matrix: { os: ["ubuntu-latest", "macos-latest", "windows-latest"] } });
    expect(job["runs-on"]).toBe("${{ matrix.os }}");
    // Nor may a job be skipped: GitHub takes a skipped check as passed.
    for (const key of ["if", "needs", "name"]) expect(job).not.toHaveProperty(key);
  }
  // And the steps that test run on every system.
  const everywhere = (job: Job) => job.steps!.filter((s) => s.run !== undefined && s.if === undefined).map((s) => s.run);
  expect(everywhere(jobs.rust)).toEqual(expect.arrayContaining(["cargo clippy --locked --all-targets -- -D warnings", "cargo test --locked"]));
  expect(everywhere(jobs.typescript)).toEqual(
    expect.arrayContaining(["bun run typecheck", "bun run test", "cargo test --locked -p caravanserai-daemon --test iroh_conformance"]),
  );
  expect(JSON.stringify([jobs, release.jobs])).not.toContain("continue-on-error");
});

test("the publish job needs the tests and the build, and runs no repository code", () => {
  expect(publish!.needs).toEqual(["test", "build"]);
  // With a condition of its own it could run after a failed test.
  expect(publish).not.toHaveProperty("if");
  expect(publish!.environment).toBe("npm");
  expect(publish!.permissions).toEqual({ "id-token": "write" });
  expect(publish!.steps!.filter((s) => s.uses).map((s) => s.uses!.split("@")[0])).toEqual(["actions/download-artifact"]);
  for (const s of publish!.steps!) expect(s.run ?? "").not.toMatch(/\b(?:bun|bunx|npx|node|cargo|git)\b/);
  // Only the last step sees the token.
  const holders = publish!.steps!.filter((s) => JSON.stringify(s).includes("secrets."));
  expect(holders).toEqual([publish!.steps!.at(-1)!]);
});

test("the build checks the tag is on main first, and the tarballs it uploads are the ones it checked", () => {
  const at = (find: (s: Step) => boolean) => build!.steps!.findIndex(find);
  expect(named(build!, "The tagged commit is on main")).toBe(1);
  const packed = at((s) => s.run?.includes("scripts/pack.ts") === true);
  expect(build!.steps![packed]!.run).toContain("--version");
  const sums = named(build!, "Record the tarballs' sums");
  const checked = at((s) => s.run === "bun run pack:check dist/tgz");
  const uploaded = at((s) => s.uses?.startsWith("actions/upload-artifact@") === true);
  expect([packed, sums, checked, uploaded]).toEqual([packed, packed + 1, packed + 2, packed + 3]);
  expect(packed).toBeGreaterThan(1);
});

test("every action is pinned to a commit, and Bun to one version, the least that is asked for", () => {
  const steps = [release, workflow("canonical-json.yml")].flatMap((w) => Object.values(w.jobs as Record<string, Job>).flatMap((j) => j.steps ?? []));
  for (const s of steps) if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
  const bun = steps.filter((s) => s.uses?.startsWith("oven-sh/setup-bun@")).map((s) => s.with?.["bun-version"]);
  expect(bun.length).toBe(2);
  for (const v of bun) {
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(v).toBe(bun[0]);
  }
  // The least version that the packages and the docs ask for is the one that is tested.
  const source = { version: "0.1.0", license: "Apache-2.0", exports: "./src/index.ts" };
  const engines = (pkg: string) => publishedManifest(pkg, { ...source, name: `@caravanserai/${pkg}` }, {}).engines;
  expect(engines("core")).toEqual({ bun: `>=${bun[0]}` });
  // Its command runs on Node too.
  expect(engines("conformance")).toEqual({ node: ">=22.19", bun: `>=${bun[0]}` });
  for (const page of ["hosts/bun", "contributing", "upgrading"]) {
    const named = [...readFileSync(new URL(`../docs/${page}.mdx`, import.meta.url), "utf8").matchAll(/\bBun\b.*? (\d+\.\d+\.\d+) or later/g)];
    expect<unknown[]>([page, ...named.map((m) => m[1])]).toEqual([page, bun[0]]);
  }
});

// The publish step itself, with a stand-in registry and an `npm` that only
// records what it is asked to do. Needs a POSIX shell with the runner's tools.
const bash = ["/bin/bash", "C:/Program Files/Git/bin/bash.exe"].find((p) => existsSync(p));
const tools = bash !== undefined && Bun.spawnSync([bash, "-c", "command -v curl jq openssl"]).exitCode === 0;

// A step starts a shell and many small programs, which takes seconds on a
// busy machine.
setDefaultTimeout(60_000);

describe.skipIf(!tools)("the publish step", () => {
  const VERSION = "9.9.9";
  const integrity = (text: string) => `sha512-${new Bun.CryptoHasher("sha512").update(text).digest("base64")}`;
  const made: string[] = [];

  /** A new directory with a stand-in `npm` and the tarballs: each run has its own, so one cut short changes no other. */
  function workDir(): string {
    const work = mkdtempSync(join(tmpdir(), "cvs-publish-"));
    made.push(work);
    for (const d of ["bin", "tarballs"]) mkdirSync(join(work, d));
    writeFileSync(join(work, "bin", "npm"), '#!/bin/sh\necho "$*" >> "$NPM_LOG"\n');
    chmodSync(join(work, "bin", "npm"), 0o755);
    for (const pkg of PACKAGES) writeFileSync(join(work, "tarballs", `the-40-thieves-caravanserai-${pkg}-${VERSION}.tgz`), pkg);
    return work;
  }

  afterAll(() => {
    // Windows keeps a directory while a program that ran in it is still closing.
    for (const work of made) rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** Run the step. `onNpm` is what the registry answers per package; a package not listed is not on npm. */
  async function run(onNpm: Record<string, () => Response>): Promise<{ code: number; published: string[]; out: string }> {
    const work = workDir();
    const log = join(work, "npm.log");
    writeFileSync(log, "");
    using server = Bun.serve({
      port: 0,
      fetch(req) {
        const [name, version] = decodeURIComponent(new URL(req.url).pathname.slice(1)).split(/\/(?=[^/]*$)/);
        const pkg = PACKAGES.find((p) => publishedName(p) === name);
        if (pkg === undefined || version !== VERSION) return new Response("unexpected request", { status: 400 });
        return onNpm[pkg]?.() ?? new Response("version not found", { status: 404 });
      },
    });
    const step = publish!.steps!.at(-1)!;
    const p = Bun.spawn([bash!, "-c", step.run!], {
      cwd: join(work, "tarballs"),
      env: {
        ...process.env,
        PATH: `${join(work, "bin")}${delimiter}${process.env.PATH}`,
        NPM_LOG: log,
        GITHUB_REF_NAME: `packages-v${VERSION}`,
        REGISTRY: `http://127.0.0.1:${server.port}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const lines = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("publish "));
    for (const l of lines) for (const flag of ["--provenance", "--ignore-scripts"]) expect(l).toContain(flag);
    return { code, out: out + err, published: lines.map((l) => /caravanserai-([a-z]+)-9\.9\.9\.tgz/.exec(l)![1]!) };
  }

  test("the sums the build records are the ones the publish job compares", () => {
    const step = (job: Job, name: string) => job.steps![named(job, name)]!.run!;
    const work = workDir();
    const cwd = join(work, "tarballs");
    const output = join(work, "github-output");
    const sh = (script: string, env: Record<string, string>) => Bun.spawnSync([bash!, "-c", script], { cwd, env: { ...process.env, ...env } }).exitCode;
    writeFileSync(output, "");
    expect(sh(step(build!, "Record the tarballs' sums"), { GITHUB_OUTPUT: output })).toBe(0);
    const [, SUMS] = /^sums<<END_OF_SUMS\n([\s\S]*)\nEND_OF_SUMS\n$/.exec(readFileSync(output, "utf8"))!;
    expect(SUMS!.split("\n")).toHaveLength(PACKAGES.length);
    const verify = step(publish!, "The tarballs are the ones the build job checked");
    expect(sh(verify, { SUMS: SUMS! })).toBe(0);
    const core = join(cwd, `the-40-thieves-caravanserai-core-${VERSION}.tgz`);
    writeFileSync(core, "changed");
    expect(sh(verify, { SUMS: SUMS! })).not.toBe(0);
    writeFileSync(core, "core");
    writeFileSync(join(cwd, "extra.tgz"), "extra");
    expect(sh(verify, { SUMS: SUMS! })).not.toBe(0);
  });

  const as = (text: string) => () => Response.json({ dist: { integrity: integrity(text) } });

  test("publishes the tarballs in dependency order", async () => {
    expect(await run({})).toMatchObject({ code: 0, published: [...PACKAGES] });
  });

  test("a re-run skips what is already on npm with the same bytes", async () => {
    expect(await run({ jcs: as("jcs"), core: as("core") })).toMatchObject({ code: 0, published: ["standalone", "conformance"] });
  });

  test("a version on npm with other bytes stops the release", async () => {
    const r = await run({ jcs: as("jcs"), core: as("something else") });
    expect(r.code).toBe(1);
    expect(r.published).toEqual([]);
    expect(r.out).toContain("already on npm with other bytes");
  });

  test("a registry that cannot say stops the release", async () => {
    const r = await run({ jcs: () => new Response("denied", { status: 403 }) });
    expect(r.code).toBe(1);
    expect(r.published).toEqual([]);
  });
});
