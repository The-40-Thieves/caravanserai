// Wake sockets against their tokens' expiry, on fake sockets.

import { describe, expect, test } from "bun:test";
import { attach, expiryMs, live, nextExpiry, type ExpiringSocket } from "../src/wake-expiry";

class Fake implements ExpiringSocket {
  readyState = 1;
  closed: [number, string] | undefined;
  #attachment: unknown = null;
  constructor(expiresAt?: number) {
    if (expiresAt !== undefined) attach(this, expiresAt);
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

test("a token's expiry in seconds becomes whole milliseconds, never early", () => {
  expect(expiryMs("1797035468")).toBe(1_797_035_468_000);
  expect(expiryMs("1.0001")).toBe(1_001);
  expect(expiryMs("soon")).toBeUndefined();
  expect(expiryMs("")).toBeUndefined();
});
