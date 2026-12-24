// The complete examples in the host guides, taken from the pages as they
// are: each must resolve its imports and type-check where the page says to
// save it, at the repository root.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
