// The helper that repeats a run must not lose a failure of any of its runs.

import { expect, test } from "bun:test";
import { exitCode, makeReport, type Part, type Report } from "../../src/live/report";
import { inTime } from "./expected";

const good = (item: number, name: string): Part => ({ id: `${item}.${name}`, item, title: name, status: "passed" });
const failed = (item: number, name: string): Part => ({ ...good(item, name), status: "failed", reason: "wrong" });
const refused = (item: number, name: string): Part => ({ ...good(item, name), status: "not_checked", kind: "not_reached", reason: "HTTP 503" });
const late = (item: number, name: string): Part => ({ ...good(item, name), status: "not_checked", kind: "not_reached", reason: "the answers took too long for a lease of 300 ms" });

const reportOf = (parts: Part[]): Report =>
  makeReport({ url: new URL("https://live.example/boards/b/mcp"), board: "b", run: { id: "r", started_at: 0, ms: 0, complete: true, ended: null }, parts, chain: null, written: { receipts: 0, cards: 0, cards_left_open: 0 } }, (text) => text);

/** What inTime gives for runs with these parts, one after the other. */
async function given(...runs: Part[][]): Promise<Report> {
  const left = runs.map(reportOf);
  const report = await inTime(async () => left.shift()!);
  expect(left).toEqual([]);
  return report;
}

test("a run that was only late leaves nothing behind", async () => {
  const clean = [good(1, "a"), good(1, "b"), good(13, "c")];
  expect(await given([good(1, "a"), good(1, "b"), late(13, "c")], clean)).toEqual(reportOf(clean));
});

test("failures of an earlier and of the last run both show, also in the totals", async () => {
  const report = await given([failed(1, "a"), good(2, "b"), late(13, "c")], [good(1, "a"), failed(2, "b"), good(13, "c")]);
  expect(report).toEqual(reportOf([failed(1, "a"), failed(2, "b"), good(13, "c")]));
  expect(exitCode(report)).toBe(1);
});

test("an earlier error of HTTP is no pass", async () => {
  const report = await given([refused(1, "a"), late(13, "c")], [good(1, "a"), good(13, "c")]);
  expect(report).toEqual(reportOf([refused(1, "a"), good(13, "c")]));
  expect(exitCode(report)).toBe(2);
});
