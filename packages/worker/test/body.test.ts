// A request with its body in memory, as the MCP and A2A routes hand it on.

import { expect, test } from "bun:test";
import { withBody } from "../src/body";

const LIMIT = 4 * 1024 * 1024;
const post = (body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
  new Request("https://a.home.test/boards/x/mcp?q=1", { method: "POST", headers, body, duplex: "half" } as RequestInit);
/** A stream of these chunks, that fails at the end if `error` is given. */
const stream = (chunks: Uint8Array[], error?: Error) => {
  const left = [...chunks];
  return new ReadableStream<Uint8Array>({
    pull(c) {
      const next = left.shift();
      if (next) c.enqueue(next);
      else if (error) c.error(error);
      else c.close();
    },
  });
};
const bytes = (text: string) => new TextEncoder().encode(text);

test("a body that came in parts is whole, under the same URL and headers", async () => {
  const held = await withBody(post(stream([bytes('{"a":"\u00e9'), bytes('"}')]), { authorization: "Bearer tok-alice" }));
  expect([held.method, held.url]).toEqual(["POST", "https://a.home.test/boards/x/mcp?q=1"]);
  expect(held.headers.get("authorization")).toBe("Bearer tok-alice");
  expect(await held.text()).toBe('{"a":"\u00e9"}');
});

test("a body of the limit is held whole, and a larger one stays too large", async () => {
  const half = new Uint8Array(LIMIT / 2).fill(32);
  expect((await (await withBody(post(stream([half, half])))).arrayBuffer()).byteLength).toBe(LIMIT);
  expect((await (await withBody(post(stream([half, half, bytes(" "), half])))).arrayBuffer()).byteLength).toBe(LIMIT + 1);
});

test("a body in many small chunks takes the memory of its bytes, not of its chunks", async () => {
  // Each chunk is a view of one buffer that the next chunk overwrites, so a
  // body made of chunks that were kept would be the last byte over and over.
  const buffer = new Uint8Array(4096);
  const length = 200_000;
  let sent = 0;
  const small = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (sent === length) return c.close();
        buffer[0] = sent++ % 251;
        c.enqueue(buffer.subarray(0, 1));
      },
    },
    { highWaterMark: 0 },
  );
  const held = new Uint8Array(await (await withBody(post(small))).arrayBuffer());
  expect(held.byteLength).toBe(length);
  expect(held.findIndex((byte, i) => byte !== i % 251)).toBe(-1);
});

test("a body that breaks off is never taken for a whole one", async () => {
  const held = await withBody(post(stream([bytes('{"a":1}')], new Error("the sender is gone"))));
  await expect(held.text()).rejects.toThrow("the sender is gone");
});

test("a body that is declared too large is not read, nor is that of another method", async () => {
  for (const request of [
    post(stream([bytes("{}")]), { "content-length": String(LIMIT + 1) }),
    new Request("https://a.home.test/", { method: "DELETE", body: "{}" }),
    new Request("https://a.home.test/"),
  ]) {
    expect(await withBody(request)).toBe(request);
    expect(request.bodyUsed).toBe(false);
  }
});
