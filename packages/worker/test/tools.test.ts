// The tools' RPC view of a board object: refusals for other boards, and
// failed RPCs reported in full to the host but never to the client.

import { describe, expect, test } from "bun:test";
import { callTool, HostFailure } from "@caravanserai/core/tools";
import { boardTools } from "../src/tools";

const BOARD = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

function stub(fail?: Error) {
  const calls: string[] = [];
  const answer = async (name: string) => {
    calls.push(name);
    if (fail) throw fail;
    return { ok: { items: [], epoch: "e", cursor: 0 } };
  };
  return {
    calls,
    rpc: {
      send: () => answer("send"),
      inbox: () => answer("inbox"),
      ack: () => answer("ack"),
      ready: () => answer("ready"),
    },
  };
}

describe("boardTools", () => {
  test("a call naming another board is refused without reaching the object", async () => {
    const s = stub();
    const tools = boardTools(BOARD, s.rpc, () => {});
    expect(await tools.inbox(OTHER, "bob")).toMatchObject({ error: "wrong_board" });
    expect(await tools.ack(OTHER, "bob", "e", 1)).toMatchObject({ error: "wrong_board" });
    expect(await tools.ready(OTHER, "bob")).toMatchObject({ error: "wrong_board" });
    expect(s.calls).toEqual([]);
    await tools.inbox(BOARD, "bob");
    expect(s.calls).toEqual(["inbox"]);
  });

  test("a failed RPC reaches onError in full and the client as a fixed message", async () => {
    const secret = new Error("SQLITE_CORRUPT at /var/do/board.sqlite: SELECT seed FROM _cv_host");
    const reported: unknown[] = [];
    const tools = boardTools(BOARD, stub(secret).rpc, (e) => reported.push(e));
    const failure = await tools.inbox(BOARD, "bob").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(HostFailure);
    expect((failure as Error).message).toBe("the board is unavailable");
    expect(reported).toEqual([secret]);
    // Through the tool call too: nothing of the internal text gets out.
    const viaTool = await callTool(tools, "bob", "inbox", { board: BOARD }).catch((e: unknown) => e);
    expect(String((viaTool as Error).message)).not.toContain("SQLITE");
  });
});
