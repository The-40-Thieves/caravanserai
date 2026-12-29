// Runs the shared vectors of signed objects in spec/vectors: signatures,
// receipts, home records and federation frames.

import { describe, expect, test } from "bun:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chooseHome, usableKey, type Verdict, verifyChain, verifyHomeRecord, verifySig } from "../src/verify";
import { checkFrame } from "./frames";

const spec = join(import.meta.dir, "../../../spec");
const read = (path: string) => JSON.parse(readFileSync(join(spec, path), "utf8"));
const load = (name: string) => read(`vectors/${name}`) as Record<string, any[]>;

const signatures = load("signatures.json");
const receipts = load("receipts.json");
const homes = load("homes.json");
const frames = load("frames.json");

/** What a vector says of a verdict that has a check number. */
const expected = (v: any): Verdict => (v.valid ? { ok: true } : { ok: false, check: v.check, message: expect.any(String) });

describe("signatures.json", () => {
  for (const v of signatures.keys!) {
    test(`key ${v.id}`, () => {
      expect(usableKey(v.key) !== undefined).toBe(v.valid);
    });
  }
  for (const v of signatures.vectors!) {
    test(v.id, async () => {
      expect(await verifySig(v.key, v.message, v.sig)).toBe(v.valid);
    });
  }
});

describe("receipts.json", () => {
  for (const v of receipts.vectors!) {
    test(v.id, async () => {
      expect(await verifyChain(v.receipts, v.key, v.envelopes)).toEqual(expected(v));
    });
  }
});

describe("homes.json", () => {
  for (const v of homes.vectors!) {
    test(v.id, async () => {
      const got = await verifyHomeRecord(v.record, v.key, v.board);
      expect(got).toEqual(v.valid ? { ok: true } : { ok: false, message: v.reason });
    });
  }
  for (const v of homes.choices!) {
    test(`choice ${v.id}`, async () => {
      const got = await chooseHome(v.records, v.key, v.board);
      expect(got.ok ? ["home", got.home] : [got.reason, undefined]).toEqual([v.choice, v.home]);
    });
  }
});

describe("frames.json", () => {
  for (const v of frames.vectors!) {
    test(v.id, async () => {
      expect(await checkFrame(v.frame, v)).toEqual(expected(v));
    });
  }
});

// README.md, "What has no vector": the core drops these at check 1 too.
test("a frame whose error has a wrong form fails check 1", async () => {
  const v = frames.vectors!.find((v) => v.id === "result-error");
  const { error } = JSON.parse(v.frame).body;
  // Check 1 comes before the signature, so nothing is signed again here.
  const got = async (error: unknown) => {
    const frame = JSON.parse(v.frame);
    return checkFrame(JSON.stringify({ ...frame, body: { ...frame.body, error } }), v);
  };
  expect(await got(error)).toEqual({ ok: true });
  const { message, ...unsaid } = error;
  for (const bad of [unsaid, { ...error, details: 2 }, { ...error, details: [] }, { ...error, details: null }, { ...error, note: "x" }]) {
    expect([bad, await got(bad)]).toEqual([bad, { ok: false, check: 1, message: expect.any(String) }]);
  }
});

const schemaNames = ["common", "envelope", "error", "receipt", "tools", "wake-event", "home-record", "federation"];
const schemas = Object.fromEntries(schemaNames.map((n) => [n, read(`schemas/${n}.schema.json`)]));
const validator = (name: string) => new AjvJsonSchemaValidator().getValidator({ $defs: schemas, $ref: schemas[name].$id });

// The verifiers look only at what a check names, so they would not see an
// object of the wrong shape in a vector that is marked valid.
test("the valid vectors fit the JSON schemas", () => {
  const fit = (name: string, texts: string[]) => {
    const check = validator(name);
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect([text, check(JSON.parse(text)).errorMessage]).toEqual([text, undefined]);
  };
  const valid = (file: Record<string, any[]>) => file.vectors!.filter((v) => v.valid);
  fit("receipt", valid(receipts).flatMap((v) => v.receipts));
  fit("envelope", valid(receipts).flatMap((v) => v.envelopes ?? []));
  fit("home-record", valid(homes).map((v) => v.record));
  fit("federation", valid(frames).map((v) => v.frame));
});

test("the schema of a home record refuses each wrong home locator", () => {
  const check = validator("home-record");
  const wrong = homes.vectors!.filter((v) => v.reason === "home");
  expect(wrong.length).toBeGreaterThan(1);
  // Whether an address names this board is no matter of shape.
  expect(wrong.filter((v) => check(JSON.parse(v.record)).valid).map((v) => v.id)).toEqual(["home-board-other"]);
});

test("the schemas of a locator and of the id of a frame refuse what is no ULID", () => {
  // The first character holds the top 3 bits of 128, so it is 0 to 7.
  const none = (ulid: string) => `8${ulid.slice(1)}`;
  const record = JSON.parse(homes.vectors!.find((v) => v.id === "https").record);
  const check = validator("home-record");
  expect(check(record).valid).toBe(true);
  expect(check({ ...record, home: record.home.replace(record.board, none(record.board)) }).valid).toBe(false);
  const frame = JSON.parse(frames.vectors!.find((v) => v.id === "forward").frame);
  expect(validator("federation")(frame).valid).toBe(true);
  expect(validator("federation")({ ...frame, id: none(frame.id) }).valid).toBe(false);
});

test("every check has a vector, and every id is used once", () => {
  const checks = (file: Record<string, any[]>) => [...new Set(file.vectors!.flatMap((v) => v.check ?? []))].sort();
  expect(checks(receipts)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(checks(frames)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const file of [signatures, receipts, homes, frames]) {
    for (const list of Object.values(file).filter(Array.isArray)) {
      const ids = list.map((v) => v.id ?? v.name);
      expect(ids).toEqual([...new Set(ids)]);
    }
  }
});
