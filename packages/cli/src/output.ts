// What the command prints: results on stdout, everything else on stderr, as
// the daemon does. Nothing here is ever given a token, a seed or text from a
// token file.

import { join } from "node:path";

/** A line of the command's result, on stdout. */
export function result(line: string): void {
  console.log(line);
}

/** A line for the person at the terminal, on stderr. */
export function say(line: string): void {
  console.error(`caravanserai: ${line}`);
}

/** A text for the person to paste, on stderr: between empty lines, and with nothing of this command in it. */
export function paste(text: string): void {
  console.error(`\n${text}\n`);
}

/** The message of anything thrown. */
export function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The code of an error of the system or of SQLite, such as EACCES. */
export function errorCode(e: unknown): string | undefined {
  const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/**
 * `arg` as one word of a command line, just as it is. On Windows that is for
 * PowerShell, where a double-quoted `$` or backtick still means something.
 * What has neither gets double quotes, which cmd takes too. PowerShell also
 * takes a word that starts with a dash apart at a dot or a colon.
 */
export function quote(arg: string): string {
  if (process.platform !== "win32") return /^[\w.:/+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
  if (/^(?!-.*[.:])[\w.:\\/+~-]+$/.test(arg)) return arg;
  // PowerShell takes the curly quotes for the straight ones.
  return /[$`"\u201c-\u201e]/.test(arg) ? `'${arg.replace(/['\u2018-\u201b]/g, "$&$&")}'` : `"${arg}"`;
}

/** What starts this command: its name where a package manager put it, or Bun and the source file in a clone, which puts nothing on the PATH. */
export const PROGRAM = /[\\/]node_modules[\\/]/.test(import.meta.dir) ? "caravanserai" : `bun ${quote(join(import.meta.dir, "main.ts"))}`;

/** The command `name` with its arguments, for the user to run, which a shell takes as it is. The options go first: after `--`, which an agent ID that starts with a dash needs, there are none. That one is quoted on Windows: npm starts a program there through a script, and PowerShell takes a bare `--` out of what it gives a script. */
export function commandLine(name: string, positionals: readonly string[], options: Readonly<Record<string, string>> = {}): string {
  const given = Object.entries(options).flatMap(([option, value]) => [`--${option}`, quote(value)]);
  return [PROGRAM, name, ...given, ...(positionals.some((arg) => arg.startsWith("-")) ? [process.platform === "win32" ? '"--"' : "--"] : []), ...positionals.map(quote)].join(" ");
}

/** A failure the command explains itself, one line for each thing that is wrong. */
export class CliError extends Error {
  readonly lines: readonly string[];

  constructor(
    lines: string | readonly string[],
    /** 1 for a failure, 2 for a command line that is wrong, as the daemon exits. */
    readonly code: 1 | 2 = 1,
  ) {
    const all = typeof lines === "string" ? [lines] : lines;
    super(all.join("\n"));
    this.lines = all;
  }
}
