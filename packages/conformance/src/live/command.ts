// The live run as a command: arguments and tokens in, a report and an exit
// code out.

import { HELP, PROGRAM, readArgs, UsageError } from "./args";
import type { CheckId } from "./items";
import { messageOf } from "./outcome";
import { cleaner, exitCode, reportText, trouble } from "./report";
import { runLive } from "./run";
import { readTokens, TokenError } from "./secrets";

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** Ends the run early. It still tidies up. */
  signal?: AbortSignal;
  /** For tests: only these checks. */
  only?: readonly CheckId[];
}

/** Run the command. Returns its exit code: see HELP. */
export async function main(argv: string[], env: Record<string, string | undefined>, io: Io): Promise<0 | 1 | 2> {
  const say = (line: string) => io.err(`${line}\n`);
  let tidy = (text: string) => text;
  try {
    const args = readArgs(argv);
    if (args === "help") {
      io.out(`${HELP}\n`);
      return 0;
    }
    const { json, tokens: dir, ...target } = args;
    const tokens = readTokens(dir, env);
    tidy = cleaner(tokens);
    const report = await runLive({ ...target, tokens, say, signal: io.signal, only: io.only });
    // Without a single check there is nothing to read in the text.
    const begun = report.items.some((i) => i.checks.some((c) => c.ms !== undefined));
    if (json) io.out(`${JSON.stringify(report, null, 2)}\n`);
    else if (begun) io.out(reportText(report));
    if (report.run.ended !== null) say(`${PROGRAM}: stopped: ${report.run.ended}`);
    const code = exitCode(report);
    if (code === 2 && report.run.ended === null) {
      const ids = trouble(report);
      say(`${PROGRAM}: exit code 2: ${ids.length === 0 ? "no item passed" : `${ids.length} checks did not get their answer: ${ids.slice(0, 10).join(", ")}${ids.length > 10 ? " and more" : ""}`}`);
    }
    return code;
  } catch (e) {
    const known = e instanceof UsageError || e instanceof TokenError;
    say(`${PROGRAM}: ${known ? "" : "a fault in this command: "}${tidy(messageOf(e))}`);
    return 2;
  }
}
