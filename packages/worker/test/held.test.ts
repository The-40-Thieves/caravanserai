// An `inbox` call that the Worker holds (held.ts), on a fake board object and
// socket: what ends the wait, and what is asked of the object after it.

import { describe, expect, test } from "bun:test";
import { HostFailure, type InboxWait } from "@caravanserai/core/tools";
import { type HeldSocket, heldInbox, HOLD_HEADER, type HoldStub } from "../src/held";
import { boardTools } from "../src/tools";

const PAGE = { ok: { epoch: "e", cursor: 0, items: [] } };

class FakeSocket extends EventTarget implements HeldSocket {
  accepted = false;
  closed: number | undefined;
  accept(): void {
    this.accepted = true;
  }
  close(code: number): void {
    this.closed = code;
  }
}

/** A board object that answers the upgrade with `answer`, or with its socket, once `before` is done. */
function object(answer?: Response, before: () => unknown = () => {}) {
  const socket = new FakeSocket();
  const log: string[] = [];
  const asks: unknown[] = [];
  let stubs = 0;
  const fresh = (): HoldStub => {
    const n = ++stubs;
    return {
      fetch: async (request) => {
        log.push(`fetch ${n}`);
        asks.push(JSON.parse(request.headers.get(HOLD_HEADER)!));
        expect(request.headers.get("upgrade")).toBe("websocket");
        await before();
        return answer ?? { ok: false, status: 101, json: () => Promise.reject(new Error("no body")), webSocket: socket };
      },
      inbox: async (agent, limit) => {
        log.push(`inbox ${n} ${agent} ${limit}`);
        return PAGE;
      },
    };
  };
  return { socket, log, asks, fresh };
}

const settled = (promise: Promise<unknown>) => Promise.race([promise.then(() => true), Bun.sleep(20).then(() => false)]);

describe("heldInbox", () => {
  test("gives what the object answers at once, with one request and no token check", async () => {
    const news = { ok: { epoch: "e", cursor: 0, items: [{ dseq: 1 }] } };
    const { log, asks, fresh } = object(Response.json(news));
    const never = () => Promise.reject(new Error("asked"));
    const waited = () => {
      throw new Error("told");
    };
    expect(await heldInbox(fresh, "bob", 5, { ms: 1_000, seen: 3, check: never, waited })).toEqual(news);
    expect(log).toEqual(["fetch 1"]);
    expect(asks).toEqual([{ agent: "bob", limit: 5, ms: 1_000, seen: 3 }]);
  });

  test("throws for a status that is no answer", async () => {
    const failed = heldInbox(object(new Response("no", { status: 500 })).fresh, "bob", undefined, { ms: 1_000 });
    expect(await failed.catch(String)).toContain("the board object answered 500");
  });

  for (const how of ["close", "error", "time", "signal"] as const) {
    test(`the wait ends (${how}), the token is checked, and the page is read on a new stub`, async () => {
      const { socket, log, asks, fresh } = object();
      const stop = new AbortController();
      const told: number[] = [];
      const wait: InboxWait = {
        ms: how === "time" ? 1_000 : 60_000,
        signal: stop.signal,
        waited: (ms) => void told.push(ms),
        check: async () => void log.push(`check, socket closed with ${socket.closed}`),
      };
      const answer = heldInbox(fresh, "bob", undefined, wait);
      expect(await settled(answer)).toBe(false);
      expect(socket.accepted).toBe(true);
      if (how === "signal") stop.abort();
      else if (how !== "time") socket.dispatchEvent(new Event(how));
      expect(await answer).toEqual(PAGE);
      expect(log).toEqual(["fetch 1", "check, socket closed with 1000", "inbox 2 bob undefined"]);
      expect(asks).toEqual([{ agent: "bob", ms: wait.ms }]);
      expect(told).toEqual([expect.any(Number)]);
      expect(told[0]!).toBeWithin(15, 60_000);
    });
  }

  test("a signal that has fired asks for no socket, and the caller is still checked", async () => {
    const { log, fresh } = object();
    const refusal = { error: "unauthenticated" };
    const wait = { ms: 60_000, signal: AbortSignal.abort() };
    expect(await heldInbox(fresh, "bob", 5, { ...wait, check: async () => refusal })).toBe(refusal);
    expect(log).toEqual([]);
    expect(await heldInbox(fresh, "bob", 5, { ...wait, check: async () => undefined })).toEqual(PAGE);
    expect(log).toEqual(["inbox 1 bob 5"]);
  });

  test("a signal that fires while the object is asked: the caller is checked, whatever the object answers", async () => {
    const news = { ok: { epoch: "e", cursor: 0, items: [{ dseq: 1 }] } };
    const refusal = { error: "unauthenticated" };
    for (const answer of [Response.json(news), undefined]) {
      const stop = new AbortController();
      const { log, fresh } = object(answer, () => stop.abort());
      expect(await heldInbox(fresh, "bob", undefined, { ms: 60_000, signal: stop.signal, check: async () => refusal })).toBe(refusal);
      expect(log).toEqual(["fetch 1"]);
    }
    const stop = new AbortController();
    const { log, fresh } = object(Response.json(news), () => stop.abort());
    expect(await heldInbox(fresh, "bob", undefined, { ms: 60_000, signal: stop.signal, check: async () => undefined })).toEqual(news);
    expect(log).toEqual(["fetch 1"]);
  });

  test("the time that the object takes to answer is part of the wait", async () => {
    const told: number[] = [];
    const { fresh } = object(undefined, () => Bun.sleep(1_100));
    expect(await heldInbox(fresh, "bob", undefined, { ms: 1_000, waited: (ms) => void told.push(ms) })).toEqual(PAGE);
    expect(told[0]!).toBeLessThan(900);
  });
});

describe("boardTools", () => {
  const BOARD = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const rest = {} as Parameters<typeof boardTools>[1];

  test("holds only a call that waits, on this board", async () => {
    const { log, fresh } = object(Response.json(PAGE));
    const tools = boardTools(BOARD, { ...rest, inbox: async () => (log.push("plain"), PAGE) }, () => {}, fresh);
    await tools.inbox(BOARD, "bob", 1);
    await tools.inbox(BOARD, "bob", 1, { ms: 10 });
    expect(await tools.inbox("01ARZ3NDEKTSV4RRFFQ69G5FAW", "bob", 1, { ms: 10 })).toMatchObject({ error: "wrong_board" });
    expect(log).toEqual(["plain", "fetch 1"]);
  });

  test("a token check that failed after the wait is not reported as the board's failure", async () => {
    const reported: unknown[] = [];
    const tools = boardTools(BOARD, rest, (e) => reported.push(e), object().fresh);
    const down = new HostFailure("token check failed");
    expect(await tools.inbox(BOARD, "bob", undefined, { ms: 1, check: () => Promise.reject(down) }).catch((e: unknown) => e)).toBe(down);
    expect(reported).toEqual([]);
  });
});
