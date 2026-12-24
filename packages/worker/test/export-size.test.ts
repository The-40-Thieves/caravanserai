import { expect, test } from "bun:test";
import { checkMaxExport, MAX_EXPORT_BYTES } from "../src/export-size";

test("maxExportBytes must fit one RPC answer", () => {
  expect(checkMaxExport(undefined)).toBe(MAX_EXPORT_BYTES);
  expect(checkMaxExport(20_000_000)).toBe(20_000_000);
  for (const bad of [0, -1, 1.5, Number.NaN, 32 * 1024 * 1024]) expect(() => checkMaxExport(bad)).toThrow(RangeError);
});
