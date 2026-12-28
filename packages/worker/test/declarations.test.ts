// The declarations of this package can be written out, and those of a
// deployment that exports its board class. TypeScript refuses that (TS4023,
// TS4094) for a class whose type it would have to write out, private members
// and all, which is why boardObject names its return type.

import { expect, test } from "bun:test";
import { resolve } from "node:path";
import ts from "typescript";

const PACKAGE = resolve(import.meta.dir, "..");
const ENTRY = `
import wasm from "../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm";
import { boardObject } from "../src";
import { standalonePolicy } from "../../standalone/src";
export const Board = boardObject({ wasm, policy: () => standalonePolicy({ edges: [] }) });
export class Named extends Board {}
`;

test("a program that exports a board class can emit declarations", () => {
  const path = resolve(PACKAGE, "tsconfig.json");
  const { options } = ts.parseJsonConfigFileContent(ts.readConfigFile(path, ts.sys.readFile).config, ts.sys, PACKAGE, { declaration: true, noEmit: false }, path);
  const entry = resolve(PACKAGE, "test/entry.ts").replaceAll("\\", "/");
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (f) => f === entry || fileExists(f);
  host.readFile = (f) => (f === entry ? ENTRY : readFile(f));
  host.getSourceFile = (f, ...rest) => (f === entry ? ts.createSourceFile(f, ENTRY, options.target!) : getSourceFile(f, ...rest));
  const written: string[] = [];
  host.writeFile = (f) => void written.push(f);
  const program = ts.createProgram([resolve(PACKAGE, "src/index.ts"), entry, resolve(PACKAGE, "test/fixture/wasm.d.ts")], options, host);
  const { diagnostics } = program.emit();
  const found = [...ts.getPreEmitDiagnostics(program), ...diagnostics].map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
  expect(found).toEqual([]);
  expect(written.some((f) => f.endsWith("test/entry.d.ts"))).toBe(true);
}, 120_000);
