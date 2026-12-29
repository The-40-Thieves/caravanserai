// Canonical bytes for the generators, from the ECMAScript functions RFC 8785
// is defined against. Nothing here imports the code that the vectors test.

import { createHash } from "node:crypto";

export function oracle(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("not_finite");
    return Object.is(v, -0) ? "0" : String(v);
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(oracle).join(",") + "]";
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // JS string order = UTF-16 code units
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + oracle(o[k])).join(",") + "}";
}

export const sha = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");
