// The policy that the live run asks for (src/live/setup.ts).

import { expect, test } from "bun:test";
import { edgeDiff, liveEdges, ownEdges } from "../../src/live/setup";

const ids = { lead: "cv-lead", worker: "cv-worker", reviewer: "cv-reviewer" };
const none = { missing: [], extra: [] };

test("the policy has 26 rows, and lacks the ones that the refusals need", () => {
  const rows = liveEdges(ids).map((e) => `${e.subject} ${e.action} ${e.resource}`);
  expect(new Set(rows).size).toBe(26);
  for (const row of ["cv-lead send:message cv-reviewer", "cv-reviewer send:card.notify cv-lead", "cv-worker send:card.notify cv-reviewer", "cv-worker send:assign cv-lead"]) expect(rows).not.toContain(row);
});

test("the edges of whoami are compared row by row", () => {
  const [edges] = ownEdges(ids, "cv-lead");
  expect(edgeDiff(ids, "cv-lead", { edges: edges!, complete: true })).toEqual(none);
  const other = { action: "send:message", resource: "cv-reviewer" };
  expect(edgeDiff(ids, "cv-lead", { edges: [...edges!.slice(1), other], complete: true })).toEqual({ missing: [edges![0]!], extra: [other] });
  // A list that says it is not complete may lack rows, but not have others.
  expect(edgeDiff(ids, "cv-lead", { edges: [other], complete: false })).toEqual({ missing: [], extra: [other] });
  expect(edgeDiff(ids, "cv-outsider", { edges: [], complete: true })).toEqual(none);
});

test("the worker may have a row for each agent in place of *", () => {
  const [star, named] = ownEdges(ids, "cv-worker");
  expect(star).toContainEqual({ action: "send:message", resource: "*" });
  expect(named).toHaveLength(star!.length + 1);
  for (const edges of [star!, named!]) expect(edgeDiff(ids, "cv-worker", { edges, complete: true })).toEqual(none);
  // Half of them is not enough.
  expect(edgeDiff(ids, "cv-worker", { edges: named!.filter((e) => e.resource !== "cv-reviewer"), complete: true })).toEqual({ missing: [{ action: "send:message", resource: "cv-reviewer" }], extra: [] });
});

test("the rows are in the order of whoami", () => {
  for (const agent of Object.values(ids)) {
    for (const edges of ownEdges(ids, agent)) {
      const keys = edges.map((e) => `${e.action}\0${e.resource}`);
      expect(keys).toEqual([...keys].sort());
    }
  }
});
