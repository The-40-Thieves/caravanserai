// Wake sockets against their tokens' expiry and their longest life, on fake sockets.

import { describe, expect, test } from "bun:test";
import { attach, checkWakeStream, expiryMs, live, nextExpiry, type ExpiringSocket } from "../src/wake-expiry";

class Fake implements ExpiringSocket {
  readyState = 1;
  closed: [number, string] | undefined;
  #attachment: unknown = null;
  /** A token's expiry, or both times. */
  constructor(times: number | { expiresAt?: number; until?: number } = {}) {
    attach(this, typeof times === "number" ? { expiresAt: times } : times);
  }
  serializeAttachment(value: unknown): void {
    this.#attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.#attachment;
  }
  close(code: number, reason: string): void {
    this.closed = [code, reason];
    this.readyState = 2;
  }
}

describe("live", () => {
  test("an expired socket is closed with 4401 and left out; the others stay", () => {
    const [none, later, now] = [new Fake(), new Fake(2_001), new Fake(2_000)];
    expect(live([none, later, now], 2_000)).toEqual([none, later]);
    expect(now.closed).toEqual([4401, "token expired"]);
    expect(later.closed).toBeUndefined();
    expect(none.closed).toBeUndefined();
  });

  test("a socket still closing no longer counts", () => {
    const gone = new Fake();
    gone.readyState = 2;
    expect(live([gone], 0)).toEqual([]);
    expect(gone.closed).toBeUndefined();
  });

  test("with a longest life, a socket past it is closed with 1012, unless its token has expired", () => {
    const [later, now, both, old] = [new Fake({ until: 2_001 }), new Fake({ until: 2_000 }), new Fake({ expiresAt: 2_000, until: 2_000 }), new Fake()];
    expect(live([later, now, both, old], 2_000, true)).toEqual([later]);
    expect([later, now, both, old].map((s) => s.closed)).toEqual([
      undefined,
      [1012, "connect again"],
      [4401, "token expired"],
      // Opened by an older build: how old it is, nobody knows.
      [1012, "connect again"],
    ]);
  });

  test("without one, the time a socket was given is ignored", () => {
    const [none, past] = [new Fake(), new Fake({ until: 1 })];
    expect(live([none, past], 2_000, false)).toEqual([none, past]);
  });
});

test("attach keeps only the times there are", () => {
  expect(new Fake().deserializeAttachment()).toBeNull();
  expect(new Fake({ expiresAt: undefined, until: undefined }).deserializeAttachment()).toBeNull();
  expect(new Fake({ until: 5 }).deserializeAttachment()).toStrictEqual({ until: 5 });
  expect(new Fake({ expiresAt: 4, until: 5 }).deserializeAttachment()).toStrictEqual({ expiresAt: 4, until: 5 });
});

test("wakeStreamMs is null or a whole number from a second to a day", () => {
  expect(checkWakeStream(undefined)).toBe(600_000);
  for (const good of [null, 1_000, 86_400_000]) expect(checkWakeStream(good)).toBe(good);
  for (const bad of [0, 999, 1_000.5, 1.5, Number.NaN, 86_400_001]) {
    expect(() => checkWakeStream(bad)).toThrow(new RangeError("wakeStreamMs must be null or a whole number from 1000 to 86400000"));
  }
});

test("an expiry in seconds comes back as the whole milliseconds it was made from, and any other is rounded up", () => {
  // 2190000000.004 * 1000 is 2190000000004.0002.
  for (const ms of [2_190_000_000_004, 1_000_000_000_000, 1_798_987_470_123, 253_402_300_799_999]) expect(expiryMs(String(ms / 1_000)), String(ms)).toBe(ms);
  for (let ms = 2_190_000_000_000; ms < 2_190_000_002_000; ms++) expect(expiryMs(String(ms / 1_000))).toBe(ms);
  expect(expiryMs("1700000000.0004")).toBe(1_700_000_000_001);
  expect(expiryMs("1700000000")).toBe(1_700_000_000_000);
});

test("nextExpiry is the earliest expiry of the open sockets", () => {
  expect(nextExpiry([])).toBeNull();
  expect(nextExpiry([new Fake()])).toBeNull();
  const gone = new Fake(5);
  gone.readyState = 3;
  expect(nextExpiry([new Fake(), new Fake(30), new Fake(20), gone])).toBe(20);
});

test("nextExpiry counts the longest life only when there is one", () => {
  const both = new Fake({ expiresAt: 30, until: 20 });
  expect([nextExpiry([both], true), nextExpiry([both], false)]).toEqual([20, 30]);
  expect(nextExpiry([new Fake({ expiresAt: 10, until: 20 })], true)).toBe(10);
  // Past its life already, as far as anybody knows.
  expect([nextExpiry([both, new Fake()], true), nextExpiry([new Fake()], false)]).toEqual([0, null]);
});

test("a token's expiry in seconds becomes whole milliseconds, never early", () => {
  expect(expiryMs("1797035468")).toBe(1_797_035_468_000);
  expect(expiryMs("1.0001")).toBe(1_001);
  expect(expiryMs("soon")).toBeUndefined();
  expect(expiryMs("")).toBeUndefined();
});
