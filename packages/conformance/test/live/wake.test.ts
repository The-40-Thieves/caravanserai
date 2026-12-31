// The WebSocket of the live run (src/live/net.ts), on which wake events come,
// against servers that refuse it, flood it or go away.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Net, type NetLimits, Stream } from "../../src/live/net";

// The usual 5 s are too few on a busy machine.
setDefaultTimeout(60_000);

type Asked = { url: string; authorization: string | null };
const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

/** A server that sends `messages` to every WebSocket, and what it was asked. */
function serve(...messages: (string | Uint8Array)[]) {
  const asked: Asked[] = [];
  const closed: number[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      asked.push({ url: new URL(req.url).pathname + new URL(req.url).search, authorization: req.headers.get("authorization") });
      return server.upgrade(req) ? undefined : new Response("no");
    },
    websocket: {
      open: (ws) => messages.forEach((m) => void ws.send(m)),
      message: () => {},
      close: (_, code) => void closed.push(code),
    },
  });
  ends.push(() => server.stop(true));
  return { asked, closed, url: new URL(`http://127.0.0.1:${server.port}/wake/a?v=1`) };
}
function open(url: URL, limits: Partial<NetLimits> = {}): { net: Net; stream: Stream } {
  const net = new Net([url.origin], limits);
  ends.push(() => net.close());
  return { net, stream: net.stream(url, { authorization: "Bearer the-token" }) };
}

test("the token goes in the header, never in the URL, and the messages come in order", async () => {
  const { asked, url } = serve("one", "two");
  const { stream } = open(url);
  expect([await stream.next(30_000), await stream.next(30_000)]).toEqual(["one", "two"]);
  expect(asked).toEqual([{ url: "/wake/a?v=1", authorization: "Bearer the-token" }]);
  const began = performance.now();
  expect(await stream.next(100)).toBeUndefined();
  expect(performance.now() - began).toBeLessThan(30_000);
  expect(stream.ended).toBeUndefined();
});

test("a stream to an address that was not given is not opened", () => {
  const { asked, url } = serve();
  const net = new Net(["https://board.example"]);
  expect(() => net.stream(url, {})).toThrow("a request to an address that was not given");
  expect(asked).toEqual([]);
});

describe("a stream that is not to be trusted", () => {
  test("one long message ends it, and so do too many and one that is not text", async () => {
    const long = serve("first", "x".repeat(64 * 1024 + 1), "last");
    const { stream } = open(long.url);
    expect(await stream.next(30_000)).toBe("first");
    expect(await stream.next(30_000)).toBeUndefined();
    expect(stream.ended).toBe("it sent a message over 65536 characters");

    const flood = open(serve(..."abcdefgh".split("").map((c) => c.repeat(100))).url, { bodyBytes: 450 }).stream;
    for (const c of "abcd") expect(await flood.next(30_000)).toBe(c.repeat(100));
    expect(await flood.next(30_000)).toBeUndefined();
    expect(flood.ended).toBe("it sent over 450 characters");

    const binary = open(serve(new Uint8Array([1, 2])).url).stream;
    expect(await binary.next(30_000)).toBeUndefined();
    expect(binary.ended).toBe("it sent a message that is not text");
  });

  test("a redirect is not followed, and a refusal ends it", async () => {
    const { asked, url: there } = serve("hello");
    const statuses = ["302 Found", "404 Not Found"];
    for (const status of statuses) {
      const server: Server = createServer();
      server.on("upgrade", (_, socket) => socket.end(`HTTP/1.1 ${status}\r\nLocation: ${there.href.replace("http", "ws")}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      ends.push(() => server.close());
      const { stream } = open(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`));
      expect(await stream.next(30_000)).toBeUndefined();
      expect(stream.ended).toMatch(/^(it closed with 1006|the connection failed)$/);
    }
    expect(asked).toEqual([]);
  });

  test("an error ends it, as Node 22 tells of a refusal in no other way", async () => {
    const socket = { close() {} } as WebSocket;
    const stream = new Stream(socket, new AbortController().signal, 100);
    socket.onerror?.(new Event("error") as ErrorEvent);
    expect(await stream.next(1_000)).toBeUndefined();
    expect(stream.ended).toBe("the connection failed");
  });

  test("the end of the run ends it, for the one who waits too", async () => {
    const { closed, url } = serve();
    const { net, stream } = open(url);
    const waiting = stream.next(60_000).then(
      () => "a message",
      (e: Error) => e.message,
    );
    await Bun.sleep(100);
    net.stop("the run was interrupted");
    expect(await waiting).toBe("the run was interrupted");
    expect(stream.ended).toBe("the run ended");
    for (const end = performance.now() + 30_000; closed.length === 0 && performance.now() < end; ) await Bun.sleep(20);
    expect(closed).toHaveLength(1);
    expect(() => net.stream(url, {})).toThrow("the run was interrupted");
  });
});
