// The tools' view of one board object, over RPC. Kept apart from worker.ts
// (no Workers-only imports) so it runs under Bun in tests.

import type { TaskHost } from "@caravanserai/core/a2a";
import { HostFailure, type ToolHost } from "@caravanserai/core/tools";
import { heldInbox, type HoldStub } from "./held";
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
 *
 * `fresh` makes a new stub of the same object. With it, an `inbox` call that
 * waits is held (held.ts); without it, such a call is answered at once.
 */
export function boardTools(
  board: string,
  stub: Pick<BoardRpc, "send" | "inbox" | "ack" | "ready" | "getCard" | "listCards" | "whoami">,
  onError: (error: unknown) => void,
  fresh?: () => HoldStub,
): ToolHost {
  const rpc = async (call: () => Promise<Json>): Promise<Json> => {
    try {
      return await call();
    } catch (e) {
      // The token check after a wait failed, and has reported it.
      if (e instanceof HostFailure) throw e;
      onError(e);
      throw new HostFailure("the board is unavailable");
    }
  };
  return {
    send: (agent, envelope) => rpc(() => stub.send(agent, envelope)),
    inbox: async (b, agent, limit, wait) =>
      b === board ? rpc(() => (wait && fresh ? heldInbox(fresh, agent, limit, wait) : stub.inbox(agent, limit))) : wrongBoard(b),
    ack: async (b, agent, epoch, through) => (b === board ? rpc(() => stub.ack(agent, epoch, through)) : wrongBoard(b)),
    ready: async (b, agent, limit) => (b === board ? rpc(() => stub.ready(agent, limit)) : wrongBoard(b)),
    getCard: async (b, agent, card) => (b === board ? rpc(() => stub.getCard(agent, card)) : wrongBoard(b)),
    listCards: async (b, agent, query) => (b === board ? rpc(() => stub.listCards(agent, query)) : wrongBoard(b)),
    whoami: async (b, agent) => (b === board ? rpc(() => stub.whoami(agent)) : wrongBoard(b)),
  };
}

/**
 * The A2A projection's view of one board object, over RPC: only this
 * board. A failed RPC is thrown as it is; `a2aCall` reports it to its
 * `onError` once and gives the client a fixed message.
 */
export function boardTasks(board: string, stub: Pick<BoardRpc, "cards">): TaskHost {
  return {
    cards: async (b, agent, query) => (b === board ? stub.cards(agent, query) : wrongBoard(b)),
  };
}
