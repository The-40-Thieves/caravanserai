// The expiry of a wake stream whose board object has left memory. In a file
// of its own, with its own `wrangler dev`: it waits for the object to go
// idle, and Bun kills every child process when a test runs out of time.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { freePort, rawPartyline, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("a hibernated board object in workerd", () => {
  let wrangler: Awaited<ReturnType<typeof startWrangler>>;
  let host: string;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    host = `127.0.0.1:${port}`;
  }, 150_000);

  afterAll(() => {
    wrangler?.child.kill();
  });

  test("the token's expiry outlasts hibernation, and a client cannot name one", async () => {
    const created = await fetch(`http://${host}/test/boards`, { method: "POST" });
    expect(created.status).toBe(200);
    const { board } = (await created.json()) as { board: string };
    const instance = async () => ((await (await fetch(`http://${host}/test/boards/${board}/storage`)).json()) as { instance: string }).instance;
    const before = await instance();
    const url = (agent: string, token: string) => `ws://${host}/boards/${board}/partyline/wake/${agent}?v=1&token=${token}`;
    const headers = { "x-caravanserai-expires": "1" };
    const forged = new WebSocket(url("alice", "tok-alice"), { headers } as unknown as string[]);
    let closed = 0;
    forged.onclose = (e) => (closed = e.code);
    // Long enough for the idle object to leave memory (10 seconds), on a slow machine too.
    const stream = rawPartyline(url("bob", `tok-bob~${Math.ceil(Date.now() / 1_000) + 25}`));
    await stream.opened;
    expect(await stream.closed).toMatchObject({ code: 4401 });
    stream.end();
    expect(closed).toBe(0);
    expect(await instance()).not.toBe(before);
    forged.close(1000);
  }, 120_000);
});
