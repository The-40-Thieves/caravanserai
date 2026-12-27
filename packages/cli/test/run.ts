// Runs the real command as a child process, for the tests.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wasmUrl } from "@caravanserai/core/wasm";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");

/** Whether the board core is built. In CI it must be. */
export const built = existsSync(wasmUrl);
if (!built && process.env.CI) throw new Error(`wasm module missing at ${wasmUrl.pathname}`);

/** Node, when there is one here that runs TypeScript source. */
export const NODE = (() => {
  const path = Bun.which("node");
  if (!path) return undefined;
  const [major, minor] = Bun.spawnSync([path, "--version"]).stdout.toString().slice(1).split(".").map(Number);
  return major! > 22 || (major === 22 && minor! >= 18) ? path : undefined;
})();

/** How long one start of the command may take on a busy machine. */
const START_MS = 60_000;

export interface Result {
  code: number;
  out: string;
  err: string;
}

interface RunOptions {
  cwd?: string;
  /** The file calls that fail, as fail-fs.ts takes them. */
  failing?: string;
}

const spawn = (args: string[], { cwd, failing }: RunOptions = {}) =>
  Bun.spawn([process.execPath, ...(failing === undefined ? [] : ["--preload", join(import.meta.dir, "fail-fs.ts")]), MAIN, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, FAIL_FS: failing },
    ...(cwd !== undefined && { cwd }),
  });

/** Run the command to its end. */
export async function run(args: string[], options?: RunOptions): Promise<Result> {
  const child = spawn(args, options);
  const timer = setTimeout(() => child.kill(), START_MS);
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  clearTimeout(timer);
  return { code, out, err };
}

export interface Serving {
  /** Where it listens, `http://<host>:<port>`. */
  origin: string;
  /** Everything it has written to stderr so far. */
  err(): string;
  /** End it with `signal`, and wait. */
  end(signal?: NodeJS.Signals): Promise<Result>;
}

const serving = new Set<ReturnType<typeof spawn>>();

/** Start `serve` on a free port, and wait until it listens. Throws with its output if it ends first. */
export async function serve(dir: string, ...options: string[]): Promise<Serving> {
  const child = spawn(["serve", dir, "--port", "0", ...options]);
  serving.add(child);
  let err = "";
  const out = new Response(child.stdout).text();
  const timer = setTimeout(() => child.kill(), START_MS);
  const origin = await new Promise<string>((found, failed) => {
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) {
        err += decoder.decode(chunk, { stream: true });
        const at = /^caravanserai: listening on (http:\S+)$/m.exec(err)?.[1];
        if (at !== undefined) found(at);
      }
      failed(new Error(`serve ended with ${await child.exited}: ${err}`));
    })();
  });
  clearTimeout(timer);
  return {
    origin,
    err: () => err,
    async end(signal) {
      child.kill(signal);
      const code = await child.exited;
      serving.delete(child);
      return { code, out: await out, err };
    },
  };
}

/** The arguments of a command line that a message tells the user to run, as a shell reads it. */
export function shown(message: string): string[] {
  const line = /run: (bun .+)$/m.exec(message)?.[1];
  if (line === undefined) throw new Error(`no command in: ${message}`);
  const words = line.match(/(?:"[^"]*"|'[^']*'|\\'|[^\s"'])+/g)!.map((word) => word.replace(/"([^"]*)"|'([^']*)'|\\(')/g, "$1$2$3"));
  // Bun and the source file: nothing puts the command on the PATH in a clone.
  if (words[1] !== MAIN) throw new Error(`not this command: ${line}`);
  return words.slice(2);
}

const made: string[] = [];

/** A new empty directory. */
export function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-cli-"));
  made.push(dir);
  return dir;
}

/** End what the test left running, and remove its directories. */
export async function cleanUp(): Promise<void> {
  for (const child of serving) {
    child.kill("SIGKILL");
    await child.exited;
  }
  serving.clear();
  // Windows keeps a file for a moment after the program that had it open has ended.
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
