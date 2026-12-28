// caravanserai serve: run the server of server.ts until a signal ends it.

import { type Command, usage } from "../args";
import { editing } from "../edit";
import { commandLine, say } from "../output";
import { startServer } from "../server";
import { loadSetup } from "../setup";
import { readWasm } from "../wasm";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = "8787";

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
 * Resolves at Ctrl-C, and on Unix also at SIGTERM, what service managers
 * send. Windows has no SIGTERM: a process ended there gets no say. It has
 * Ctrl-Break, which Ctrl-C's handler does not see. A second signal ends the
 * process at once.
 */
function stopSignal(): Promise<void> {
  return new Promise((stop) => {
    let stopping = false;
    const onSignal = () => {
      if (stopping) process.exit(1);
      stopping = true;
      stop();
    };
    for (const signal of process.platform === "win32" ? (["SIGINT", "SIGBREAK"] as const) : (["SIGINT", "SIGTERM"] as const)) process.on(signal, onSignal);
  });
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

It reads server.json, board.json and tokens.json once, at the start: restart it
after a change.`,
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
    const stopped = stopSignal();
    // No command changes the setup between the read and the lock on the
    // boards. So one that sees no server after a change knows that the next
    // one starts with it.
    const { setup, server } = await editing(paths, async () => {
      const setup = loadSetup(paths.root);
      return { setup, server: await startServer({ ...setup, wasm: readWasm(), hostname, port: Number(port), log: say }) };
    });

    if (!isLoopback(hostname)) {
      say(`warning: other machines can reach ${hostname}, and this server has no TLS, so tokens cross the network in plain text. Put a TLS proxy in front of it, and let only the proxy reach it`);
    }
    if (setup.settings.url === undefined) {
      say(`the board has no public address, so it has no ticket. To give it one, stop the server and run: ${commandLine("init", setup.paths.root, "--url", "https://<host>")}`);
    }
    if (setup.tokens.length === 0) {
      say(`nobody can connect yet: ${setup.paths.tokens} is empty. Add each agent's ID and the SHA-256 of its token, then restart the server. See https://docs.the40thieves.dev/caravanserai/standalone#static-tokens`);
    }
    for (const board of server.boards) say(`board ${board} is at ${server.origin}/boards/${board}/mcp`);
    say(`listening on ${server.origin}`);

    await stopped;
    say("stopping");
    await server.stop();
    say("stopped");
  },
};
