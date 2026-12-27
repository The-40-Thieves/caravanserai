// What the command prints: results on stdout, everything else on stderr, as
// the daemon does. Nothing here is ever given a token, a seed or text from a
// token file.

/** A line of the command's result, on stdout. */
export function result(line: string): void {
  console.log(line);
}

/** A line for the person at the terminal, on stderr. */
export function say(line: string): void {
  console.error(`caravanserai: ${line}`);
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

/** A caravanserai command for the user to run on the setup in `root`, which is quoted when a shell would not take it as it is. */
export function commandLine(name: string, root: string, options = ""): string {
  const plain = process.platform === "win32" ? /^[\w.:\\/+~-]+$/ : /^[\w.:/+-]+$/;
  const quoted = process.platform === "win32" ? `"${root}"` : `'${root.replaceAll("'", "'\\''")}'`;
  return `caravanserai ${name} ${plain.test(root) ? root : quoted}${options && ` ${options}`}`;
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
