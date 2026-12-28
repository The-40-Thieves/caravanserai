// What `agent` and `token` take from the command line, and how it is read.

import { existsSync } from "node:fs";
import { isAgentId } from "@caravanserai/standalone";
import { type Command, usage } from "../args";
import { CliError } from "../output";
import { requireSetup, type SetupPaths, setupPaths } from "../setup";
import { isToken } from "../token-file";

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `30m`, `12h` or `90d` in milliseconds, or undefined. */
export function duration(text: string): number | undefined {
  const [, count, unit] = /^(\d{1,5})([mhd])$/.exec(text) ?? [];
  return count === undefined ? undefined : Number(count) * UNITS[unit!]! || undefined;
}

/** Agent IDs with commas between, each once, or undefined when one is no ID, or a token. No ID has a comma in it. */
export function agentList(text: string): string[] | undefined {
  const agents = text.split(",");
  return agents.every((agent) => isAgentId(agent) && !isToken(agent)) ? [...new Set(agents)] : undefined;
}

/** Board IDs with commas between, each once, or undefined when one is no ID. */
export function boardList(text: string): string[] | undefined {
  const boards = text.split(",");
  return boards.every((board) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(board)) ? [...new Set(boards)] : undefined;
}

/** The agent that `command` is given. */
export function agentGiven(agent: string | undefined, command: Command): string {
  if (!isAgentId(agent)) throw usage("the first argument must be an agent ID: 1 to 256 letters, digits and . _ : @ / + -, and no @ at the start", command);
  // It has the form of an ID too, and would be printed and kept as one.
  if (isToken(agent)) throw usage("the first argument is a token, not an agent ID", command);
  return agent;
}

/** When a token made now with this `--expires-in` ends. Absent: it does not. */
export function endOf(text: string | undefined, command: Command): { expires_at?: number } {
  if (text === undefined || text === "never") return {};
  const ms = duration(text);
  if (ms === undefined) throw usage("--expires-in must be a time such as 90d, 12h or 30m, or never", command);
  return { expires_at: Date.now() + ms };
}

/** The setup in the directory `given`, or in the current one. */
export function setupGiven(given: string | undefined): SetupPaths {
  // Not repeated: a token may have been given where the directory goes. One that is there is no token.
  if (given !== undefined && !existsSync(given)) throw new CliError("the directory that is given does not exist, or cannot be read");
  const paths = setupPaths(given ?? ".");
  requireSetup(paths);
  return paths;
}
