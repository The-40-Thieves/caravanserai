// Host-signer mode: a board opened with `key` signs each receipt through the
// host's synchronous `sign`, and the core verifies it before storing.
// Build the module first:
//   cargo build -p caravanserai-core-wasm --target wasm32-unknown-unknown --release

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Core, type Host, type Signer, type SqlValue } from "../src/index";

const WASM = new URL(
  "../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm",
  import.meta.url,
);
const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const T0 = 1_797_000_000_000;
const DOMAIN = "caravanserai/1 receipt\n";
const present = existsSync(WASM);

if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

/** A synchronous Ed25519 signer on node:crypto. */
function nodeSigner(): Signer & { publicKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x as string;
  return {
    keyId: `ed25519:${x}`,
    publicKey,
    sign: (message) => new Uint8Array(sign(null, message, privateKey)),
  };
}

type Json = Record<string, unknown>;

async function setup(boardKey: Signer, hostSign: Host["sign"]) {
  const core = await Core.load(readFileSync(WASM));
  const db = new Database(":memory:");
  const signed: Uint8Array[] = [];
  const host: Host = {
    sql: (statement, params) => db.query(statement).values(...(params as never[])) as SqlValue[][],
    now: () => T0,
    edge: (s, r, a) => s === "alice" && r === "bob" && a === "message",
    admit: () => undefined,
    approve: () => ({ approval: "allow" }),
  };
  if (hostSign) {
    host.sign = (message) => {
      signed.push(message);
      return hostSign(message);
    };
  }
  // The shell's part: one transaction per call, rolled back unless it succeeded.
  const call = (request: Json): Json => {
    db.run("BEGIN");
    const out = core.call(host, request);
    db.run("ok" in out ? "COMMIT" : "ROLLBACK");
    return out;
  };
  const opened = core.call(host, { op: "open", board: BOARD, key: boardKey.keyId });
  expect(opened).toEqual({ ok: { key: boardKey.keyId } });
  expect(call({ op: "init", nonce: "07".repeat(16) })).toEqual({ ok: {} });
  const send = (id: string) =>
    call({
      op: "send",
      agent: "alice",
      envelope: JSON.stringify({ v: 1, board: BOARD, message_id: id, recipient: "bob", kind: "message", payload: {} }),
    });
  const count = (table: string) => (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  const receipts = () => count("receipts");
  /** Rows a send writes before it signs: all must roll back with the receipt. */
  const stored = () => ({ receipts: count("receipts"), messages: count("messages"), deliveries: count("deliveries") });
  return { core, host, send, receipts, stored, signed };
}

describe.skipIf(!present)("host signer", () => {
  test("a good signature commits and verifies under the board key", async () => {
    const key = nodeSigner();
    const { send, receipts, signed } = await setup(key, key.sign);
    const out = send("m1") as { ok: { receipt: string } };
    expect(out.ok.receipt).toBeString();
    const receipt = JSON.parse(out.ok.receipt);
    expect(receipt.key).toBe(key.keyId);
    expect(signed).toHaveLength(1);
    const message = signed[0]!;
    expect(new TextDecoder().decode(message).startsWith(DOMAIN)).toBe(true);
    const sig = Buffer.from(receipt.sig, "base64url");
    expect(verify(null, message, key.publicKey, sig)).toBe(true);
    expect(receipts()).toBe(1);
  });

  test("a signature by another key rolls back", async () => {
    const key = nodeSigner();
    const other = nodeSigner();
    const { send, stored } = await setup(key, other.sign);
    expect(send("m1")).toHaveProperty("host_error");
    expect(stored()).toEqual({ receipts: 0, messages: 0, deliveries: 0 });
  });

  test("a signature of the wrong length rolls back", async () => {
    const key = nodeSigner();
    const { send, stored } = await setup(key, (m) => key.sign(m).slice(0, 63));
    expect(send("m1")).toHaveProperty("host_error");
    expect(stored()).toEqual({ receipts: 0, messages: 0, deliveries: 0 });
  });

  test("a signer that throws rolls back", async () => {
    const key = nodeSigner();
    const { send, stored } = await setup(key, () => {
      throw new Error("hsm offline");
    });
    expect(send("m1")).toEqual({ host_error: "hsm offline" });
    expect(stored()).toEqual({ receipts: 0, messages: 0, deliveries: 0 });
  });

  test("a host without sign rolls back", async () => {
    const { send, stored } = await setup(nodeSigner(), undefined);
    expect(send("m1")).toEqual({ host_error: "host has no receipt signer" });
    expect(stored()).toEqual({ receipts: 0, messages: 0, deliveries: 0 });
  });

  test("open refuses both seed and key, neither, or a malformed key", async () => {
    const core = await Core.load(readFileSync(WASM));
    const host: Host = {
      sql: () => [],
      now: () => T0,
      edge: () => false,
      admit: () => undefined,
      approve: () => ({ approval: "deny" }),
    };
    const key = nodeSigner().keyId;
    const seed = "07".repeat(32);
    for (const [request, path] of [
      [{ seed, key }, "open"],
      [{}, "open"],
      [{ key: key.slice("ed25519:".length) }, "key"],
      [{ key: `${key}A` }, "key"],
    ] as const) {
      const out = core.call(host, { op: "open", board: BOARD, ...request });
      expect(out).toMatchObject({ error: "bad_request", details: { path } });
    }
  });
});
