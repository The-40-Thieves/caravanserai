// Sealing a board's seed for a move (spec 12.4 step 3, threat model F-11).

import { describe, expect, test } from "bun:test";
import { createSealKey, isSealKey, openSeed, SealError, sealKeyOf, sealSeed } from "../src/seal";

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const OTHER = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
const AT = `https://b.example/boards/${BOARD}`;
const seed = () => crypto.getRandomValues(new Uint8Array(32));

describe("sealed seeds", () => {
  test("a seal opens with the new home's secret, for its board and locator", async () => {
    const { publicKey, secret } = await createSealKey();
    expect(isSealKey(publicKey)).toBe(true);
    expect(sealKeyOf(secret)).toBe(publicKey);
    const s = seed();
    const sealed = await sealSeed(s, publicKey, BOARD, AT);
    expect(sealed).toMatch(/^sealed-seed\.v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{64}$/);
    // The seed's hex is nowhere in the seal.
    expect(sealed).not.toContain(Buffer.from(s).toString("hex"));
    expect(await openSeed(sealed, secret, BOARD, AT)).toEqual(s);
    // Two seals of one seed differ: a fresh ephemeral key and nonce each time.
    expect(await sealSeed(s, publicKey, BOARD, AT)).not.toBe(sealed);
  });

  test("a seal for another board, another locator or another key does not open", async () => {
    const { publicKey, secret } = await createSealKey();
    const sealed = await sealSeed(seed(), publicKey, BOARD, AT);
    await expect(openSeed(sealed, secret, OTHER, AT)).rejects.toBeInstanceOf(SealError);
    await expect(openSeed(sealed, secret, BOARD, `${AT}x`)).rejects.toBeInstanceOf(SealError);
    const other = await createSealKey();
    await expect(openSeed(sealed, other.secret, BOARD, AT)).rejects.toBeInstanceOf(SealError);
  });

  test("an altered seal does not open", async () => {
    const { publicKey, secret } = await createSealKey();
    const sealed = await sealSeed(seed(), publicKey, BOARD, AT);
    const parts = sealed.split(".");
    // Flip one ciphertext character to another valid one with the same low bits.
    const ct = parts[4]!;
    parts[4] = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
    await expect(openSeed(parts.join("."), secret, BOARD, AT)).rejects.toBeInstanceOf(SealError);
    await expect(openSeed("sealed-seed.v1.x", secret, BOARD, AT)).rejects.toBeInstanceOf(SealError);
    await expect(openSeed(sealed, "x25519-secret:nope", BOARD, AT)).rejects.toBeInstanceOf(SealError);
  });

  test("bad inputs to sealSeed are refused", async () => {
    const { publicKey } = await createSealKey();
    await expect(sealSeed(new Uint8Array(31), publicKey, BOARD, AT)).rejects.toBeInstanceOf(SealError);
    await expect(sealSeed(seed(), "ed25519:abc", BOARD, AT)).rejects.toBeInstanceOf(SealError);
    expect(isSealKey("x25519:short")).toBe(false);
    // A low-order point (all zeros) gives a zero shared secret: refused.
    await expect(sealSeed(seed(), `x25519:${"A".repeat(43)}`, BOARD, AT)).rejects.toThrow(SealError);
  });
});
