// Helpers for tests that run the fixture Worker under `wrangler dev` in local
// workerd: a free port, the wrangler child process, and a partyline client.

import { type ChildProcess, spawn } from "node:child_process";
import { connect, createServer } from "node:net";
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

/** Start `wrangler dev` on the fixture, or on the `config` in `cwd`, and resolve once it serves. */
export async function startWrangler(
  port: number,
  { cwd = fileURLToPath(new URL("..", import.meta.url)), config = "test/fixture/wrangler.jsonc", args = [] as string[] } = {},
): Promise<{ child: ChildProcess; log: () => string }> {
  const bin = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const child = spawn(
    nodeBinary(),
    [bin, "dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--show-interactive-dev-session=false", ...args],
    { cwd, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } },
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
export function partyline(url: string, onFrame?: (f: Frame) => void, headers: Record<string, string> = {}) {
  const frames: Frame[] = [];
  const raw: string[] = [];
  let closed: { code: number; reason: string } | undefined;
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  ws.onmessage = (e) => {
    const text = String(e.data);
    raw.push(text);
    if (text === "pong") return;
    const frame = JSON.parse(text) as Frame;
    frames.push(frame);
    onFrame?.(frame);
  };
  ws.onclose = (e) => {
    closed = { code: e.code, reason: e.reason };
  };
  const until = async (check: () => boolean, what: string, ms = 30_000) => {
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

/**
 * A partyline client on a bare socket, for when the server closes it: a
 * WebSocket client reports a close only once the connection ends, which
 * local workerd leaves for 10 seconds. `opened` settles at the first frame, and
 * rejects when the stream closes before it. `closed` settles when the server's
 * close frame arrives; `frames` grows as they come.
 */
export function rawPartyline(url: string) {
  const { hostname, port, pathname, search, host } = new URL(url);
  const socket = connect(Number(port), hostname);
  socket.write(
    [`GET ${pathname}${search} HTTP/1.1`, `Host: ${host}`, "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join("\r\n"),
  );
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<{ code: number; reason: string; at: number }>();
  const frames: Frame[] = [];
  let data = Buffer.alloc(0);
  let upgraded = false;
  socket.on("error", (e) => {
    opened.reject(e);
    closed.reject(e);
  });
  // Whoever waits for one of them still sees the error. Where nobody does, it
  // must not fail the test file that runs next.
  opened.promise.catch(() => {});
  closed.promise.catch(() => {});
  socket.on("data", (chunk: Buffer) => {
    data = Buffer.concat([data, chunk]);
    if (!upgraded) {
      const end = data.indexOf("\r\n\r\n");
      if (end === -1) return;
      upgraded = true;
      data = data.subarray(end + 4);
    }
    // Server frames are unmasked: an opcode byte, then a 7- or 16-bit length.
    while (data.length >= 2) {
      const long = data[1] === 126;
      if (long && data.length < 4) return;
      const start = long ? 4 : 2;
      const end = start + (long ? data.readUInt16BE(2) : data[1]!);
      if (data.length < end) return;
      const body = data.subarray(start, end);
      if ((data[0]! & 0x0f) === 8) {
        const [code, reason] = [body.readUInt16BE(0), body.subarray(2).toString()];
        opened.reject(new Error(`closed with ${code} before the first frame: ${reason}`));
        closed.resolve({ code, reason, at: Date.now() });
      } else {
        frames.push(JSON.parse(body.toString()) as Frame);
        opened.resolve();
      }
      data = data.subarray(end);
    }
  });
  return { opened: opened.promise, closed: closed.promise, frames, end: () => socket.destroy() };
}
