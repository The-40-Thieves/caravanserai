#!/usr/bin/env bun
// The caravanserai command. Results go to stdout and everything else to
// stderr. It exits with 0, with 1 when a command fails, and with 2 when the
// command line is wrong.

import { type Command, commandHelp, help, parse, usage } from "./args";
import { init } from "./commands/init";
import { serve } from "./commands/serve";
import { ticket } from "./commands/ticket";
import { CliError, errorCode, reason, result, say } from "./output";

/** Every command, in the order the help lists them. */
export const COMMANDS: readonly Command[] = [init, serve, ticket];

async function main(argv: string[]): Promise<void> {
  const [name, ...rest] = argv;
  if (name === "--help" || name === "-h" || name === "help") return result(help(COMMANDS));
  if (name === undefined) throw usage("a command is needed");
  const command = COMMANDS.find((c) => c.name === name);
  if (!command) throw usage("no such command");
  const args = parse(command, rest);
  if (args === "help") return result(commandHelp(command));
  await command.run(args);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
    process.exit(0);
  } catch (e) {
    if (e instanceof CliError) {
      for (const line of e.lines) say(line);
      process.exit(e.code);
    }
    // What the system refused is no bug of ours: a line says it, not a stack trace.
    if (errorCode(e) === undefined) throw e;
    say(reason(e));
    process.exit(1);
  }
}
