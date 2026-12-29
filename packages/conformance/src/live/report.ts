// What the live run says at its end: each item of section 16 as passed,
// failed or not checked, as text and as JSON. An item is passed only when
// every part of it was checked and passed.

import { SUITE_VERSION } from "../version";
import { ITEMS } from "./items";
import type { ReasonKind, Status } from "./outcome";
import { redactor, type Tokens } from "./secrets";

export type PartStatus = Status | "not_applicable";

/** The result of one check, or a gap. */
export interface Part {
  id: string;
  item: number;
  status: PartStatus;
  /** How long the check took. Absent when it did not begin. */
  ms?: number;
  /** For a part that was not checked. */
  kind?: ReasonKind;
  /** Why it has not passed. */
  reason?: string;
}

/** What a run has to tell. */
export interface Facts {
  url: URL;
  board: string;
  run: Report["run"];
  parts: readonly Part[];
  chain: Report["chain"];
  written: Report["written"];
}

export interface ItemReport {
  item: number;
  title: string;
  status: Status;
  parts: Record<PartStatus, number>;
  checks: Omit<Part, "item">[];
}

/** The JSON report. */
export interface Report {
  v: 1;
  suite: { name: string; version: string };
  spec: string;
  target: { url: string; board: string };
  /** `id` is null when the run ended before it had one, and `ended` says why a run ended early. */
  run: { id: string | null; started_at: number; ms: number; complete: boolean; ended: string | null };
  counts: Record<Status, number>;
  items: ItemReport[];
  /** What the receipts that were seen amount to. Null when there are none or they do not verify. */
  chain: { receipts: number; links: number; unseen: number; from_start: boolean } | null;
  /** `cards_left_open` is null when the cleanup broke off, so that nobody knows. */
  written: { receipts: number; cards: number; cards_left_open: number | null };
}

/** The most characters of one text from the server. */
const LONGEST = 300;

/** Text from a server, on one line and without anything that a terminal would act on. */
function clean(text: string): string {
  const out = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  return out.length > LONGEST ? `${out.slice(0, LONGEST - 3)}...` : out;
}

/** Makes a text fit to print: no token, no control characters, not too long. */
export function cleaner(tokens: Tokens): (text: string) => string {
  const redact = redactor(tokens);
  // First the tokens: a cut could leave half of one.
  return (text) => clean(redact(text));
}

/** The status of an item with these parts. */
export function itemStatus(parts: readonly PartStatus[]): Status {
  if (parts.includes("failed")) return "failed";
  return parts.includes("not_checked") || !parts.includes("passed") ? "not_checked" : "passed";
}

/** The report on `facts`. Every text in it that can come from the server goes through `tidy`. */
export function makeReport({ url, board, run, parts, chain, written }: Facts, tidy: (text: string) => string): Report {
  const counts = { passed: 0, failed: 0, not_checked: 0 };
  const items = Object.entries(ITEMS).map(([number, title]): ItemReport => {
    const own = parts.filter((p) => p.item === Number(number));
    const status = itemStatus(own.map((p) => p.status));
    counts[status]++;
    const count = (s: PartStatus) => own.filter((p) => p.status === s).length;
    return {
      item: Number(number),
      title,
      status,
      parts: { passed: count("passed"), failed: count("failed"), not_checked: count("not_checked"), not_applicable: count("not_applicable") },
      checks: own.map(({ id, status, ms, kind, reason }) => ({ id, status, ...(ms !== undefined && { ms }), ...(kind !== undefined && { kind }), ...(reason !== undefined && { reason: tidy(reason) }) })),
    };
  });
  return {
    v: 1,
    suite: { name: "@the-40-thieves/caravanserai-conformance", version: SUITE_VERSION },
    spec: "caravanserai/1",
    target: { url: url.origin + url.pathname, board },
    run: { ...run, ended: run.ended === null ? null : tidy(run.ended) },
    counts,
    items,
    chain,
    written,
  };
}

const WORD: Record<Status, string> = { passed: "passed", failed: "FAILED", not_checked: "not checked" };
/** The reasons in words. */
export const KIND: Record<ReasonKind, string> = {
  needs_hook: "needs a hook inside the server",
  needs_setup: "needs more setup",
  not_offered: "the server does not have it",
  other_surface: "not a matter of this endpoint",
  not_reached: "the check did not get its answer",
  runner_error: "a fault in this command",
};

/** The report for a person to read. */
export function reportText({ target, run, counts, items, chain, written }: Report): string {
  const lines = [
    `${counts.passed} passed, ${counts.failed} failed, ${counts.not_checked} not checked of ${items.length}`,
    `Board ${target.board} at ${new URL(target.url).host}, run ${run.id ?? "not begun"}, ${Math.round(run.ms / 1000)} s, ${written.receipts} receipts written`,
  ];
  if (chain) lines.push(`Receipts seen: ${chain.receipts}. Links to the receipt before checked: ${chain.links}. Receipts between them not seen: ${chain.unseen}`);
  if (written.cards_left_open !== 0) lines.push(`Cards left open: ${written.cards_left_open ?? "not known, as the cleanup broke off. The next run on this board cancels them"}`);
  if (run.ended !== null) lines.push(`The run ended early: ${run.ended}`);
  lines.push("");
  for (const { item, title, status, parts, checks } of items) {
    const share = status === "not_checked" && parts.passed > 0 ? `: ${parts.passed} of ${parts.passed + parts.not_checked} parts passed` : "";
    lines.push(`${WORD[status].padEnd(11)}  ${String(item).padStart(2)}  ${title}${share}`);
    for (const { id, status, kind, reason } of checks) {
      if (status === "failed" || status === "not_checked") lines.push(`${" ".repeat(17)}${id}: ${reason}${kind === undefined ? "" : ` (${KIND[kind]})`}`);
    }
  }
  lines.push("", "Not checked is not passed. This run says nothing about those rules.");
  return `${lines.join("\n")}\n`;
}

/** 1 when an item failed, 0 when the run was made to its end and has something to show, else 2. */
export function exitCode({ run, counts, items }: Report): 0 | 1 | 2 {
  if (counts.failed > 0) return 1;
  const trouble = items.some((i) => i.checks.some((c) => c.kind === "not_reached" || c.kind === "runner_error"));
  return run.ended !== null || trouble || counts.passed === 0 ? 2 : 0;
}
