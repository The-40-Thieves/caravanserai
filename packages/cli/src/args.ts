// The command line: subcommands, their options and their help. A command says
// what it takes, and this file refuses everything else. An error names an
// option, never the value it was given, which could be a secret typed in the
// wrong place.

import { parseArgs } from "node:util";
import { CliError, PROGRAM } from "./output";

export interface OptionSpec {
  /** What the help calls the option's value. */
  value: string;
  help: string;
}

export interface Args {
  /** The arguments that are no options. */
  positionals: string[];
  /** The value of each option given. */
  options: Record<string, string | undefined>;
}

export interface Command {
  /** The words after `caravanserai`. */
  name: string;
  /** The arguments it takes, as the help shows them. */
  takes: string;
  /** The most arguments it takes. */
  most: number;
  /** One line for the list of commands. */
  summary: string;
  /** What else its own help says. */
  about: string;
  options: Record<string, OptionSpec>;
  run(args: Args): Promise<void>;
}

/** A command line that is wrong. */
export function usage(message: string, command?: Command): CliError {
  return new CliError(`${message}. For what it takes, run: ${PROGRAM}${command ? ` ${command.name}` : ""} --help`, 2);
}

/** The arguments of `command`, or "help" when they ask for it. */
export function parse(command: Command, argv: string[]): Args | "help" {
  const known = Object.fromEntries(Object.keys(command.options).map((name) => [name, { type: "string" as const }]));
  // Not strict: its errors can repeat a value. The checks are below.
  const { tokens } = parseArgs({
    args: argv,
    options: { ...known, help: { type: "boolean", short: "h" } },
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const args: Args = { positionals: [], options: {} };
  let help = false;
  for (const token of tokens) {
    if (token.kind === "positional") args.positionals.push(token.value);
    if (token.kind !== "option") continue;
    const { name, rawName, value, inlineValue } = token;
    if (name === "help") {
      if (value !== undefined) throw usage("--help takes no value", command);
      help = true;
      continue;
    }
    if (!Object.hasOwn(command.options, name)) throw usage(`unknown option ${rawName}`, command);
    if (!value || (!inlineValue && value.startsWith("-"))) throw usage(`${rawName} needs a value`, command);
    // The last one would win without a word.
    if (args.options[name] !== undefined) throw usage(`${rawName} is given twice`, command);
    args.options[name] = value;
  }
  if (help) return "help";
  if (args.positionals.length > command.most) throw usage("too many arguments", command);
  return args;
}

const columns = (rows: [string, string][]): string => {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`).join("\n");
};

/** The help of one command. */
export function commandHelp(command: Command): string {
  const options = Object.entries(command.options).map(([name, o]): [string, string] => [`--${name} <${o.value}>`, o.help]);
  return [
    `${command.summary}.`,
    `Usage: caravanserai ${command.name} ${command.takes}${options.length > 0 ? " [options]" : ""}`,
    command.about,
    `Options:\n${columns([...options, ["-h, --help", "Print this help"]])}`,
  ].join("\n\n");
}

/** The help of the whole command. */
export function help(commands: readonly Command[]): string {
  return [
    "Set up a caravanserai board, serve it and share it.",
    "Usage: caravanserai <command> [options]",
    `Commands:\n${columns(commands.map((c) => [`${c.name} ${c.takes}`, c.summary]))}`,
    'Run "caravanserai <command> --help" for its options.',
  ].join("\n\n");
}
