// An `inbox` call that waits for a delivery (spec section 11), held in the
// Worker. The board object lets a WebSocket stand for the call: under one it
// can hibernate, where a promise of its own would keep it in memory for the
// whole wait. The socket carries nothing. The object closes it when a
// delivery to the agent is stored, and for whatever else ends the wait early.
// No Workers imports, so it runs (and is tested) anywhere.

import type { InboxWait } from "@caravanserai/core/tools";
import type { BoardRpc } from "./rpc";

type Json = Record<string, unknown>;

/** The header with which the Worker asks the board object to hold a call: a `HeldAsk` as JSON. */
export const HOLD_HEADER = "x-caravanserai-hold";

export interface HeldAsk {
  agent: string;
  limit?: number;
  /** The longest the Worker holds the call, in milliseconds. */
  ms: number;
  seen?: number;
}

/** What this needs of the Worker's end of the socket. */
export interface HeldSocket {
  accept(): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
  close(code: number, reason: string): void;
}

/** What this needs of a board object's stub. */
export type HoldStub = Pick<BoardRpc, "inbox"> & {
  fetch(request: Request): Promise<Pick<Response, "ok" | "status" | "json"> & { readonly webSocket?: HeldSocket | null }>;
};

/**
 * The agent's inbox. If nothing is new it comes once the object has closed
 * the socket, the time is over or the signal fires, and only if `check` gives
 * no refusal. A signal that fires before the call is held asks `check` too,
 * and one that has fired already asks for no socket: that could end the wait
 * of another call. The time counts from the request for the socket, since the
 * object holds the call before its answer is here. `stub` makes a new stub
 * for each request: one whose object was reset during the wait does not work
 * again.
 */
export async function heldInbox(stub: () => HoldStub, agent: string, limit: number | undefined, wait: InboxWait): Promise<Json> {
  const { ms, seen, signal, check, waited } = wait;
  const read = async () => (await check?.()) ?? stub().inbox(agent, limit);
  if (signal?.aborted) return read();
  const asked = performance.now();
  const ask: HeldAsk = { agent, ms, ...(limit !== undefined && { limit }), ...(seen !== undefined && { seen }) };
  const answer = await stub().fetch(new Request("https://board/inbox", { headers: { upgrade: "websocket", [HOLD_HEADER]: JSON.stringify(ask) } }));
  const socket = answer.webSocket;
  if (!socket) {
    if (!answer.ok) throw new Error(`the board object answered ${answer.status} to an inbox call that waits`);
    const page = (await answer.json()) as Json;
    return signal?.aborted ? ((await check?.()) ?? page) : page;
  }
  const began = performance.now();
  await new Promise<void>((resolve) => {
    const over = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", over);
      resolve();
    };
    const timer = setTimeout(over, Math.max(0, ms - (began - asked)));
    signal?.addEventListener("abort", over, { once: true });
    socket.addEventListener("close", over);
    socket.addEventListener("error", over);
    socket.accept();
    if (signal?.aborted) over();
  });
  try {
    socket.close(1000, "over");
  } catch {
    // Already closed.
  }
  waited?.(performance.now() - began);
  return read();
}
