// The examples in the guides, taken from the pages as they are. A host
// guide's program must resolve its imports and type-check where the page says
// to save it, at the repository root. The workflow page's calls must run, in
// the page's order, and get the answers it shows. That needs the release wasm
// build.

import { BoardHost } from "@caravanserai/core/host";
import { callTool } from "@caravanserai/core/tools";
import { loadConfig, standalonePolicy } from "@caravanserai/standalone";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";

const ROOT = resolve(import.meta.dir, "..");

/** The code block a page titles `name`. */
function example(page: string, name: string): string {
  const text = readFileSync(join(ROOT, page), "utf8").replaceAll("\r\n", "\n");
  const code = new RegExp(`^\`\`\`ts ${name.replace(".", "\\.")}\\n([\\s\\S]*?)^\`\`\`$`, "m").exec(text)?.[1];
  if (code === undefined) throw new Error(`${page} has no ${name} example`);
  return code;
}

/** What TypeScript says about `code` saved as `name` at the root, under the options of `config` and with the declarations in `types`. */
function check(code: string, name: string, config: string, types: readonly string[]): string[] {
  const path = join(ROOT, config);
  const { options } = ts.parseJsonConfigFileContent(ts.readConfigFile(path, ts.sys.readFile).config, ts.sys, resolve(path, ".."), undefined, path);
  const file = join(ROOT, name).replaceAll("\\", "/");
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile } = host;
  host.fileExists = (f) => f === file || fileExists(f);
  host.readFile = (f) => (f === file ? code : readFile(f));
  const program = ts.createProgram([file, ...types.map((t) => join(ROOT, t))], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

describe("the host guides", () => {
  for (const [page, name, config, types] of [
    ["docs/hosts/bun.mdx", "server.ts", "tsconfig.json", []],
    ["docs/hosts/durable-object.mdx", "main.ts", "packages/worker/tsconfig.json", ["packages/worker/test/fixture/wasm.d.ts"]],
  ] as const) {
    test(`${name} of ${page} runs from the repository root`, () => {
      const code = example(page, name);
      for (const { path } of new Bun.Transpiler({ loader: "ts" }).scanImports(code)) {
        if (path.startsWith("@caravanserai/")) expect(Bun.resolveSync(path, ROOT)).toContain("packages");
      }
      expect(check(code, name, config, types)).toEqual([]);
    }, 120_000);
  }
});

const WASM = join(ROOT, "target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm");
if (!existsSync(WASM) && process.env.CI) throw new Error(`wasm module missing at ${WASM}`);

/** The write the workflow page shows held for approval, and the reference it shows for it. */
const HELD = { message_id: "docs-14.completed", ref: "publish-docs-14" };

describe.skipIf(!existsSync(WASM))("the workflow guide", () => {
  test("every call runs and gets the answer the page shows", async () => {
    const page = readFileSync(join(ROOT, "docs/workflows.mdx"), "utf8").replaceAll("\r\n", "\n");
    const blocks = [...page.matchAll(/^```json (.+)\n([\s\S]*?)^```$/gm)].map((m) => ({ title: m[1]!, json: m[2]! }));
    // A block with no title, or another language, would be skipped unseen.
    expect(blocks).toHaveLength(page.match(/^```\w/gm)!.length);

    let now = Date.now();
    const config = loadConfig(blocks.shift()!.json);
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-guide-"));
    let host: BoardHost | undefined;
    try {
      // The page's own policy, under the default limits. Its gate never holds
      // a write, so this host's holds one, the first time it is asked.
      const asked: unknown[] = [];
      const policy = () => {
        const page = standalonePolicy(config, { now: () => now });
        const approve: typeof page.approve = (stored) => {
          if ((stored as { message_id?: unknown }).message_id === HELD.message_id && asked.push(stored) === 1) return { approval: "hold", ref: HELD.ref };
          return page.approve(stored);
        };
        return { ...page, approve };
      };
      host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy });
      // What the page writes for the board and an epoch, and what they are here.
      const actual: Record<string, string> = { "01JF3Q2Z8X5V7W9Y0A1B2C3D4E": (await host.create()).board };
      const parse = (json: string) => JSON.parse(json.replace(/[0-9A-HJKMNP-TV-Z]{26}/g, (id) => actual[id] ?? id));
      let calls = 0;
      while (blocks.length > 0) {
        const { title, json } = blocks.shift()!;
        const [, agent, tool] = /^(\w+) calls (\w+)$/.exec(title) ?? [];
        if (!agent || !tool) throw new Error(`"${title}" is not a call`);
        now += tool === "heartbeat" ? 200_000 : 1000; // the page says to wait a third of the lease
        const result = await callTool(host, agent, tool, parse(json));
        const shown = ["Answer", "Refused"].includes(blocks[0]?.title ?? "") ? blocks.shift()! : undefined;
        const at = `${title} (${JSON.parse(json).message_id ?? JSON.parse(json).envelope?.message_id ?? "read"})`;
        expect([at, result.isError === true, result.structuredContent]).toEqual([at, shown?.title === "Refused", expect.anything()]);
        if (shown) {
          const { epoch } = JSON.parse(shown.json);
          if (epoch) actual[epoch] = (result.structuredContent as { epoch: string }).epoch;
          expect(result.structuredContent as object).toMatchObject(parse(shown.json));
        }
        calls++;
      }
      expect(calls).toBeGreaterThan(20);
      // The held write was held, and then repeated as it was.
      expect(asked).toHaveLength(2);
      expect(asked[1]).toEqual(asked[0]);
    } finally {
      await host?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
