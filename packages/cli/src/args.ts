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
  /** The words after `caravanserai`: one, or two such as `agent add`. */
  name: string;
  /** The arguments it takes, as the help shows them. */
  takes: string;
  /** The fewest arguments it takes. Default: none. */
  least?: number;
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
  // An empty one is what a variable that is not set leaves.
  if (args.positionals.slice(0, command.least).filter(Boolean).length < (command.least ?? 0)) throw usage("an argument is missing", command);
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
    "Set up a caravanserai board, let agents in, serve it and share it.",
    "Usage: caravanserai <command> [options]",
    `Commands:\n${columns(commands.map((c) => [`${c.name} ${c.takes}`, c.summary]))}`,
    'Run "caravanserai <command> --help" for its options.',
  ].join("\n\n");
}

/** The command that `argv` starts with and the arguments after it, or the help it asks for. */
export function choose(commands: readonly Command[], argv: string[]): { command: Command; rest: string[] } | { help: string } {
  const [first, second] = argv;
  if (first === undefined) throw usage("a command is needed");
  if (first === "--help" || first === "-h" || first === "help") return { help: help(commands) };
  for (const command of commands) {
    const words = command.name.split(" ");
    if (words.every((word, i) => word === argv[i])) return { command, rest: argv.slice(words.length) };
  }
  const group = commands.filter((c) => c.name.startsWith(`${first} `));
  if (group.length === 0) throw usage("no such command");
  if (second === "--help" || second === "-h") return { help: help(group) };
  throw usage(`${first} takes ${group.map((c) => c.name.split(" ")[1]).join(" or ")}`);
}
