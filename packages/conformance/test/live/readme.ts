// The parts of the package's README that tests run or compare with the code,
// so that it cannot say what no longer works.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Edge } from "../../src/live/setup";

/** The whole README. */
export const README = readFileSync(join(import.meta.dir, "../../README.md"), "utf8").replaceAll("\r\n", "\n");

/** The text under a heading, up to the next one. */
export function section(heading: string): string {
  const [, text] = README.split(new RegExp(`^#+ ${heading}$`, "m"));
  if (text === undefined) throw new Error(`the README has no section "${heading}"`);
  return text.split(/^#+ /m)[0]!;
}

/** The code blocks of `kind` in a text, without the indent of the list they are in. */
const blocks = (text: string, kind: string): string[] =>
  [...text.matchAll(/^( *)```(.*)\n([\s\S]*?)^ *```$/gm)].flatMap(([, indent, language, code]) => (language === kind ? [code!.replaceAll(new RegExp(`^${indent}`, "gm"), "")] : []));

const SETUP = section("With the caravanserai command line");

/** The commands of the setup, one on a line, in order. */
export const COMMANDS = blocks(SETUP, "bash").flatMap((code) => code.trimEnd().split("\n"));

/** The text of the board.json that the setup puts in place. */
export const POLICY = blocks(SETUP, "json board.json")[0]!;

/** The edges in it. */
export const policyEdges = (): Edge[] => (JSON.parse(POLICY) as { edges: Edge[] }).edges;
