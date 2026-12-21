import { expect, test } from "bun:test";
import { publishedManifest } from "./pack";

const source = { name: "@caravanserai/core", version: "0.1.0", exports: "./src/index.ts" };

test("publish the declared workspace license", () => {
  expect(publishedManifest("core", { ...source, license: "Apache-2.0" }, {}).license).toBe("Apache-2.0");
});

test("do not manufacture or silently change missing or inconsistent license metadata", () => {
  expect(() => publishedManifest("core", source, {})).toThrow("license metadata");
  expect(() => publishedManifest("core", { ...source, license: "MIT" }, {})).toThrow("license metadata");
});
