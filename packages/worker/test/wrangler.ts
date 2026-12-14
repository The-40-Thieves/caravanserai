// Helpers for tests that run the fixture Worker under `wrangler dev` in local
// workerd: a free port, the wrangler child process, and a partyline client.

import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);

export type Frame = { t: string; [k: string]: any };

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/**
 * Node, as an absolute path: wrangler must run under Node (it will not
 * forward requests under Bun). Set CARAVANSERAI_NODE to pin a binary;
 * otherwise it is resolved once here rather than by spawn at each call.
 */
function nodeBinary(): string {
  const pinned = process.env.CARAVANSERAI_NODE;
  const found = pinned && isAbsolute(pinned) ? pinned : Bun.which("node");
  if (!found || !isAbsolute(found)) throw new Error("node not found: set CARAVANSERAI_NODE to its absolute path");
  return found;
}

/** Start `wrangler dev` on the fixture and resolve once it serves. */
export async function startWrangler(port: number): Promise<{ child: ChildProcess; log: () => string }> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const bin = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const child = spawn(
    nodeBinary(),
    [bin, "dev", "-c", "test/fixture/wrangler.jsonc", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--show-interactive-dev-session=false"],
    { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } },
  );
  let out = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`wrangler dev did not start:\n${out}`)), 120_000);
    const onData = (d: Buffer) => {
      out += d.toString();
      if (/Ready on/.test(out)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`wrangler dev exited (${code}):\n${out}`));
    });
  });
  return { child, log: () => out };
}

/** A partyline client socket that collects frames. */
export function partyline(url: string) {
  const frames: Frame[] = [];
  const raw: string[] = [];
  let closed: { code: number; reason: string } | undefined;
  const ws = new WebSocket(url);
  ws.onmessage = (e) => {
    const text = String(e.data);
    raw.push(text);
    if (text !== "pong") frames.push(JSON.parse(text) as Frame);
  };
  ws.onclose = (e) => {
    closed = { code: e.code, reason: e.reason };
  };
  const until = async (check: () => boolean, what: string, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; frames ${JSON.stringify(frames)}; closed ${JSON.stringify(closed)}`);
      await Bun.sleep(25);
    }
  };
  return {
    ws,
    frames,
    raw,
    closed: () => closed,
    until,
    /** Wait for the close the server sends right after accepting. */
    async closedWith() {
      await until(() => closed !== undefined, "close");
      return closed!;
    },
    close: () => ws.close(1000),
  };
}

