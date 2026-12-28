// The server name of each board: a label, so a function that fails gives the
// default and a report, never a failed request.

import { describe, expect, test } from "bun:test";
import { serverName, type ServerNameOption } from "../src/name";

const B = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const BAD = "boardWorker's `name` function must return a letter, then up to 31 letters, digits or hyphens, or undefined for the default";

/** The name for one option, and what `onError` got. */
function named<Env>(option: ServerNameOption<Env> | undefined, env: Env, board = B) {
  const errors: unknown[] = [];
  return { name: serverName(option, env, board, (e) => errors.push(e)), errors };
}

describe("serverName", () => {
  test("no option gives the default", () => {
    expect(named(undefined, {})).toEqual({ name: "caravanserai", errors: [] });
  });

  test("a fixed string is used as it is, also one that no function may return", () => {
    expect(named("My boards", {})).toEqual({ name: "My boards", errors: [] });
  });

  test("a function gets the environment and the board", () => {
    const other = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const env = { NAMES: { [B]: "release-board", [other]: "docs-board" } as Record<string, string | undefined> };
    const option = (e: typeof env, board: string) => e.NAMES[board];
    expect(named(option, env)).toEqual({ name: "release-board", errors: [] });
    expect(named(option, env, other)).toEqual({ name: "docs-board", errors: [] });
  });

  test("a function that returns undefined gives the default, and is no failure", () => {
    expect(named(() => undefined, {})).toEqual({ name: "caravanserai", errors: [] });
  });

  test("good names come back unchanged", () => {
    for (const good of ["a", "Docs-2", "a".repeat(32)]) expect(named(() => good, {})).toEqual({ name: good, errors: [] });
  });

  test("anything else gives the default and one report", () => {
    const names = ["", "a".repeat(33), "2docs", "-docs", "docs_board", "docs board", "docs.board", "docs\n", "bücher", B];
    for (const bad of [...names, null, 7, {}, Promise.resolve("docs")]) {
      const { name, errors } = named(() => bad as string, {});
      expect(name).toBe("caravanserai");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(TypeError);
      expect((errors[0] as TypeError).message).toBe(BAD);
    }
  });

  test("a function that throws gives the default, and its own error is reported", () => {
    const error = new Error("no names today");
    const { name, errors } = named(() => {
      throw error;
    }, {});
    expect(name).toBe("caravanserai");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(error);
  });

  test("a reporter that throws changes nothing", () => {
    const report = () => {
      throw new Error("no reports either");
    };
    const failing = () => {
      throw new Error("no names today");
    };
    expect(serverName(failing, {}, B, report)).toBe("caravanserai");
    expect(serverName(() => "", {}, B, report)).toBe("caravanserai");
  });
});
