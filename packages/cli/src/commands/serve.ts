// caravanserai serve: run the server of server.ts until a signal ends it.

import { type Command, usage } from "../args";
import { editing } from "../edit";
import { commandLine, say } from "../output";
import { startServer } from "../server";
import { loadSetup } from "../setup";
import { readWasm } from "../wasm";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = "8787";

/** Whether only programs on this machine reach a server on `host`. */
export function isLoopback(host: string): boolean {
  let name: string;
  try {
    // A URL has one form for each IP address, however it is written.
    name = new URL(`http://${host.includes(":") ? `[${host}]` : host}`).hostname;
  } catch {
    return false;
  }
  // The last one is 127.0.0.0/8 as an IPv6 address.
  return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\])$/.test(name);
}

/**
 * Aborted at Ctrl-C, and on Unix also at SIGTERM, what service managers
 * send. Windows has no SIGTERM: a process ended there gets no say. It has
 * Ctrl-Break, which Ctrl-C's handler does not see. A second signal ends the
 * process at once.
 */
function stopSignal(): AbortSignal {
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(1);
    stop.abort();
  };
  for (const signal of process.platform === "win32" ? (["SIGINT", "SIGBREAK"] as const) : (["SIGINT", "SIGTERM"] as const)) process.on(signal, onSignal);
  return stop.signal;
}

export const serve: Command = {
  name: "serve",
  takes: "[dir]",
  most: 1,
  summary: "Serve the boards of a directory that init made",
  about: `Serves the MCP tools at /boards/<board>/mcp, and the home record, the wake
stream and the A2A projection beside it, until Ctrl-C, or SIGTERM on Linux and
macOS. "dir" is the current directory by default. One server at a time can use
it.

It takes a change to tokens.json or board.json by itself, within about a second.
If the file has a mistake, the version before it stays in force, and the log
says so every minute. A change to server.json needs a restart.`,
  options: {
    host: { value: "address", help: `The address to listen on. Default: ${DEFAULT_HOST}, for this machine only` },
    port: { value: "number", help: `The port to listen on, or 0 for any free one. Default: ${DEFAULT_PORT}` },
  },
  async run({ positionals, options }) {
    const hostname = (options.host ?? DEFAULT_HOST).replace(/^\[(.*)\]$/, "$1");
    const port = options.port ?? DEFAULT_PORT;
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw usage("--port must be a number from 0 to 65535", serve);
    // For its errors. What counts is read again below.
    const { paths } = loadSetup(positionals[0] ?? ".");
    const signal = stopSignal();
    // The server of the Bun guide reads its files again at this one, and it ends a program that does not handle it. Windows has no such signal.
    if (process.platform !== "win32") process.on("SIGUSR2", () => say("no signal is needed: this server looks at tokens.json and board.json twice a second"));
    // No command changes the setup between the read and the lock on the
    // boards. So one that sees no server after a change knows that the next
    // one starts with it.
    const start = async () => {
      const setup = loadSetup(paths.root);
      return { setup, server: await startServer({ ...setup, wasm: readWasm(), hostname, port: Number(port), log: say, signal }) };
    };
    const started = await editing(paths, start, signal).catch((e: unknown) => {
      if (!signal.aborted || e !== signal.reason) throw e;
    });
    // Told to stop before it listened.
    if (!started) return say("stopped");
    const { setup, server } = started;

    if (!isLoopback(hostname)) {
      say(`warning: other machines can reach ${hostname}, and this server has no TLS, so tokens cross the network in plain text. Put a TLS proxy in front of it, and let only the proxy reach it`);
    }
    if (setup.settings.url === undefined) {
      say(`the board has no public address, so it has no ticket. To give it one, stop the server and run: ${commandLine("init", [setup.paths.root], { url: "https://<host>" })}`);
    }
    if (setup.tokens.length === 0) {
      say(`nobody can connect yet: ${setup.paths.tokens} is empty. To let an agent in, run: ${commandLine("agent add", ["<agent>", setup.paths.root])}`);
    }
    for (const board of server.boards) say(`board ${board} is at ${server.origin}/boards/${board}/mcp`);
    say(`listening on ${server.origin}`);

    if (!signal.aborted) await new Promise((stop) => signal.addEventListener("abort", stop));
    say("stopping");
    await server.stop();
    say("stopped");
  },
};
