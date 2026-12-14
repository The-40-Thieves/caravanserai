// The tools' view of one board object, over RPC. Kept apart from worker.ts
// (no Workers-only imports) so it runs under Bun in tests.

import type { TaskHost } from "@caravanserai/core/a2a";
import { HostFailure, type ToolHost } from "@caravanserai/core/tools";
import type { BoardRpc } from "./rpc";

type Json = Record<string, unknown>;

function wrongBoard(board: string): Json {
  return { error: "wrong_board", message: `board ${board} is not served at this resource`, status: 400 };
}

/**
 * The token is bound to `board`, so a call naming another board is refused,
 * never routed. A failed RPC is a host failure, which the transport reports
 * as an internal error. Its text can carry internals (paths, SQL, stack
 * details), so it goes to `onError` and the client gets a fixed message.
 */
export function boardTools(
  board: string,
  stub: Pick<BoardRpc, "send" | "inbox" | "ack" | "ready">,
  onError: (error: unknown) => void,
): ToolHost {
  const rpc = async (call: () => Promise<Json>): Promise<Json> => {
    try {
      return await call();
    } catch (e) {
      onError(e);
      throw new HostFailure("the board is unavailable");
    }
  };
  return {
    send: (agent, envelope) => rpc(() => stub.send(agent, envelope)),
    inbox: async (b, agent, limit) => (b === board ? rpc(() => stub.inbox(agent, limit)) : wrongBoard(b)),
    ack: async (b, agent, epoch, through) => (b === board ? rpc(() => stub.ack(agent, epoch, through)) : wrongBoard(b)),
    ready: async (b, agent, limit) => (b === board ? rpc(() => stub.ready(agent, limit)) : wrongBoard(b)),
  };
}

/**
 * The A2A projection's view of one board object, over RPC, on the same
 * terms as `boardTools`: only this board, and a failed RPC goes to
 * `onError` while the caller gets a fixed message.
 */
export function boardTasks(board: string, stub: Pick<BoardRpc, "cards">, onError: (error: unknown) => void): TaskHost {
  return {
    cards: async (b, agent, query) => {
      if (b !== board) return wrongBoard(b);
      try {
        return await stub.cards(agent, query);
      } catch (e) {
        onError(e);
        throw new HostFailure("the board is unavailable");
      }
    },
  };
}
