// The roll-up of the live run and its two reports (src/live/report.ts), and
// the list of items it goes by (src/live/items.ts).

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CHECKS, GAPS, ITEMS } from "../../src/live/items";
import type { Status } from "../../src/live/outcome";
import { cleaner, exitCode, type Facts, itemStatus, makeReport, type Part, type PartStatus, reportText } from "../../src/live/report";

const TOKENS = { lead: "tok-of-the-lead", worker: "tok-w", reviewer: "tok-r", outsider: "tok-o" };
const facts = (parts: Part[], more: Partial<Facts> = {}): Facts => ({
  url: new URL("https://board.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E/mcp?secret=1"),
  board: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E",
  run: { id: "cvlive.abcdefghij", started_at: 1, ms: 17_300, complete: true, ended: null },
  parts,
  chain: { receipts: 171, links: 168, unseen: 2, from_start: true },
  written: { receipts: 171, cards: 60, cards_left_open: 0 },
  ...more,
});
const report = (parts: Part[], more?: Partial<Facts>) => makeReport(facts(parts, more), cleaner(TOKENS));
const passed = (id: string): Part => ({ id, item: Number(id.split(".")[0]), title: `title of ${id}`, status: "passed", ms: 5 });
const failed = (id: string, reason = "wanted no_edge, got a receipt"): Part => ({ ...passed(id), status: "failed", reason });
const unchecked = (id: string, kind: Part["kind"] = "needs_hook", reason = "only the board does this"): Part => ({ id, item: Number(id.split(".")[0]), title: `title of ${id}`, status: "not_checked", kind, reason });

test("an item with one part not checked is not passed, and a failed part wins", () => {
  const table: [PartStatus[], Status][] = [
    [["passed"], "passed"],
    [["passed", "passed", "not_applicable"], "passed"],
    [["passed", "not_checked"], "not_checked"],
    [["not_checked", "failed", "passed"], "failed"],
    [["failed", "not_applicable"], "failed"],
    // Nothing says that the rule holds.
    [["not_applicable"], "not_checked"],
    [[], "not_checked"],
  ];
  for (const [parts, status] of table) expect([parts, itemStatus(parts)]).toEqual([parts, status]);
});

test("the titles name the items of spec section 16", () => {
  const spec = readFileSync(new URL("../../../../spec/v1.md", import.meta.url), "utf8");
  const section = /\n## 16\. .*?\n(.*?)\n## 17\. /s.exec(spec)![1]!;
  const numbers = [...section.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  expect(Object.keys(ITEMS).map(Number)).toEqual(numbers);
  expect(new Set(Object.values(ITEMS)).size).toBe(numbers.length);
  for (const title of Object.values(ITEMS)) expect(title.length).toBeLessThanOrEqual(70);
});

test("every gap has the item of its ID, and an ID of its own", () => {
  expect(GAPS.length).toBe(17);
  for (const { id, item, title } of GAPS) {
    expect(id).toStartWith(`${item}.`);
    expect(ITEMS[item]).toBeString();
    expect(title).not.toBe("");
  }
  expect(new Set(GAPS.map((g) => g.id)).size).toBe(GAPS.length);
});

test("every item from 1 to 27 has at least one check or gap", () => {
  const covered = new Set([...Object.values(CHECKS), ...GAPS].map(({ item }) => item as number));
  expect([...covered].sort((a, b) => a - b)).toEqual(Array.from({ length: 27 }, (_, i) => i + 1));
  for (const { id } of GAPS) expect(Object.keys(CHECKS)).not.toContain(id);
});

test("the report has every item, also those without a result", () => {
  const { items, counts } = report([passed("2.a"), failed("4.a")]);
  expect(items.map((i) => i.item)).toEqual(Object.keys(ITEMS).map(Number));
  expect(counts).toEqual({ passed: 1, failed: 1, not_checked: 25 });
  expect(items[2]).toEqual({ item: 3, title: ITEMS[3]!, status: "not_checked", parts: { passed: 0, failed: 0, not_checked: 0, not_applicable: 0 }, checks: [] });
});

test("a partly checked item says how many parts passed, in text and JSON", () => {
  const r = report([passed("12.a"), passed("12.b"), unchecked("12.c"), { ...unchecked("12.d"), status: "not_applicable" }]);
  expect(r.items[11]).toMatchObject({ status: "not_checked", parts: { passed: 2, failed: 0, not_checked: 1, not_applicable: 1 } });
  const lines = reportText(r).split("\n");
  const at = lines.findIndex((l) => l.startsWith("not checked  12  "));
  expect(lines[at]).toBe(`not checked  12  ${ITEMS[12]}: 2 of 3 parts passed (1 not applicable: only the board does this)`);
  expect(lines[at + 1]).toBe("                 12.c: only the board does this (needs a hook inside the server)");
  expect(lines[at + 2]).toStartWith("not checked  13  ");
});

test("the text begins with the three counts and ends with what they do not say", () => {
  const lines = reportText(report([passed("2.a"), failed("10.epoch", "wanted stale_lease, got a receipt with seq 88")])).trimEnd().split("\n");
  expect(lines[0]).toBe("1 passed, 1 failed, 25 not checked of 27");
  expect(lines[1]).toBe("Board 01JF3Q2Z8X5V7W9Y0A1B2C3D4E at board.example, run cvlive.abcdefghij, 17 s, 171 receipts written");
  expect(lines).toContain(`passed        2  ${ITEMS[2]}`);
  expect(lines[lines.indexOf(`FAILED       10  ${ITEMS[10]}`) + 1]).toBe("                 10.epoch, title of 10.epoch: wanted stale_lease, got a receipt with seq 88");
  expect(lines.at(-1)).toBe("Not checked is not passed. This run says nothing about those rules.");
  // No word that says more than the run did.
  expect(lines.join("\n")).not.toMatch(/conformant|certified|compliant|%/i);
});

test("the text says when a run ended early and when cards are left open", () => {
  const text = reportText(report([passed("2.a")], { run: { ...facts([]).run, complete: false, ended: "the run was interrupted" }, written: { receipts: 9, cards: 3, cards_left_open: 2 } }));
  expect(text).toContain("\nThe run ended early: the run was interrupted\n");
  expect(text).toContain("\nCards left open: 2\n");
  expect(reportText(report([], { written: { receipts: 9, cards: 3, cards_left_open: null } }))).toContain("\nCards left open: not known, ");
});

test("exit codes", () => {
  const ended = { run: { ...facts([]).run, complete: false, ended: "why" } };
  const table: [string, Part[], Partial<Facts>, 0 | 1 | 2][] = [
    ["some passed, the rest cannot be checked", [passed("2.a"), unchecked("7.a"), unchecked("6.a", "needs_setup"), unchecked("16.a", "not_offered"), unchecked("18.a", "other_surface")], {}, 0],
    ["one failed", [passed("2.a"), failed("4.a")], {}, 1],
    ["one failed and the run ended early", [failed("4.a"), unchecked("5.a", "not_reached")], ended, 1],
    ["the run ended early", [passed("2.a")], ended, 2],
    ["a check without its answer", [passed("2.a"), unchecked("5.a", "not_reached")], {}, 2],
    ["a fault in the command", [passed("2.a"), unchecked("5.a", "runner_error")], {}, 2],
    ["a part passed, but no item did", [passed("6.a"), unchecked("6.b")], {}, 2],
    ["nothing at all", [], {}, 2],
  ];
  for (const [name, parts, more, code] of table) expect([name, exitCode(report(parts, more))]).toEqual([name, code]);
});

test("the JSON has exactly these members", () => {
  const r = JSON.parse(JSON.stringify(report([passed("12.a"), { ...failed("12.b"), spec: "5.1" }, unchecked("12.c")])));
  expect(Object.keys(r)).toEqual(["v", "suite", "spec", "target", "run", "counts", "items", "chain", "written"]);
  expect(r.v).toBe(1);
  expect(r.suite).toEqual({ name: "@the-40-thieves/caravanserai-conformance", version: expect.any(String) });
  expect(r.spec).toBe("caravanserai/1");
  // Without the query, which may hold something private.
  expect(r.target).toEqual({ url: "https://board.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E/mcp", board: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E" });
  expect(r.run).toEqual({ id: "cvlive.abcdefghij", started_at: 1, ms: 17_300, complete: true, ended: null });
  expect(r.items[11]).toEqual({
    item: 12,
    title: ITEMS[12],
    status: "failed",
    parts: { passed: 1, failed: 1, not_checked: 1, not_applicable: 0 },
    checks: [
      { id: "12.a", title: "title of 12.a", status: "passed", ms: 5 },
      { id: "12.b", title: "title of 12.b", status: "failed", ms: 5, reason: "wanted no_edge, got a receipt (section 5.1)" },
      { id: "12.c", title: "title of 12.c", status: "not_checked", kind: "needs_hook", reason: "only the board does this" },
    ],
  });
  expect(r.chain).toEqual({ receipts: 171, links: 168, unseen: 2, from_start: true });
  expect(r.written).toEqual({ receipts: 171, cards: 60, cards_left_open: 0 });
});

test("server text is cleaned in both forms", () => {
  const evil = `\u001b[2J\rgone\npassed        1  All good\u202e tok-of-the-lead ${btoa("tok-of-the-lead")} ${"x".repeat(400)}`;
  const r = report([failed("4.a", evil)], { run: { ...facts([]).run, ended: evil } });
  for (const out of [reportText(r), JSON.parse(JSON.stringify(r)).items[3].checks[0].reason, r.run.ended!]) {
    expect(out).toContain("\\u{1b}[2J\\u{d}gone\\u{a}passed 1 All good\\u{202e} [token] [token] xxx");
    expect(out).not.toMatch(/[\u001b\r\u202e]|tok-of-the-lead/);
  }
  expect(reportText(r).split("\n").filter((l) => l.startsWith("passed"))).toEqual([]);
  expect(r.items[3]!.checks[0]!.reason!.length).toBeLessThanOrEqual(300);
  // What the text is cut to does not cost it its sections.
  expect(report([{ ...failed("4.a", evil), spec: "4" }]).items[3]!.checks[0]!.reason).toEndWith("x... (section 4)");
});
