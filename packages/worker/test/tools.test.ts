// The tools' RPC view of a board object: refusals for other boards, and
// failed RPCs reported in full to the host but never to the client.

import { describe, expect, test } from "bun:test";
import { callTool, HostFailure } from "@caravanserai/core/tools";
import { a2aCall } from "@caravanserai/core/a2a";
import { boardTasks, boardTools } from "../src/tools";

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
      getCard: (agent: string, card: string) => answer(`getCard ${agent} ${card}`),
      listCards: (agent: string, query: object) => answer(`listCards ${agent} ${JSON.stringify(query)}`),
      whoami: (agent: string) => answer(`whoami ${agent}`),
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
    expect(await tools.getCard(OTHER, "bob", "T1")).toMatchObject({ error: "wrong_board" });
    expect(await tools.listCards(OTHER, "bob", {})).toMatchObject({ error: "wrong_board" });
    expect(await tools.whoami(OTHER, "bob")).toMatchObject({ error: "wrong_board" });
    expect(s.calls).toEqual([]);
    await tools.inbox(BOARD, "bob");
    await tools.getCard(BOARD, "bob", "T1");
    await tools.listCards(BOARD, "bob", { role: "holder" });
    await tools.whoami(BOARD, "bob");
    expect(s.calls).toEqual(["inbox", "getCard bob T1", 'listCards bob {"role":"holder"}', "whoami bob"]);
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

describe("boardTasks", () => {
  test("only this board's cards are read, and a failed RPC is never shown to the client", async () => {
    const calls: unknown[] = [];
    const tasks = boardTasks(
      BOARD,
      {
        cards: async (agent, query) => {
          calls.push([agent, query]);
          return { ok: { cards: [], total: 0, more: false } };
        },
      },
    );
    expect(await tasks.cards(OTHER, "bob", {})).toMatchObject({ error: "wrong_board" });
    expect(calls).toEqual([]);
    expect(await tasks.cards(BOARD, "bob", { limit: 1 })).toMatchObject({ ok: { cards: [] } });
    expect(calls).toEqual([["bob", { limit: 1 }]]);

    const secret = new Error("SQLITE_CORRUPT at /var/do/board.sqlite");
    const reported: unknown[] = [];
    const failing = boardTasks(BOARD, { cards: () => Promise.reject(secret) });
    const req = new Request("https://a.test/boards/x/a2a", {
      method: "POST",
      headers: { "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ListTasks" }),
    });
    // Reported once, by a2aCall, as the RPC failed.
    const res = await a2aCall(failing, BOARD, "bob", req, { onError: (e) => reported.push(e) });
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32603, message: "internal error" } });
    expect(text).not.toContain("SQLITE");
    expect(reported).toEqual([secret]);
  });
});
