// The deployment's public origin: required, and never taken from a request
// that was not local.

import { describe, expect, test } from "bun:test";
import { originOf } from "../src/origin";

const at = (url: string) => new URL(url);

describe("originOf", () => {
  test("a missing option is refused at construction, with what to set", () => {
    expect(() => originOf(undefined as never)).toThrow(/`origin` option/);
    expect(() => originOf("")).toThrow(/origin/);
  });

  test("the configured origin is used whatever the request", () => {
    for (const origin of ["https://boards.example.com", "https://boards.example.com/", () => "https://boards.example.com"]) {
      expect(originOf(origin)({}, at("https://other.example/boards/x"))).toEqual({ origin: "https://boards.example.com", local: false });
      expect(originOf(origin)({}, at("http://127.0.0.1:8787/boards/x"))).toEqual({ origin: "https://boards.example.com", local: false });
    }
  });

  test("only a bare origin is accepted: https, or http on this machine", () => {
    for (const bad of ["boards.example.com", "http://boards.example.com", "https://boards.example.com/base", "https://u@boards.example.com", "https://boards.example.com?x"]) {
      expect(() => originOf(bad)).toThrow(/origin/);
      expect(() => originOf(() => bad)({}, at("http://localhost/"))).toThrow(/origin/);
    }
    expect(originOf("http://localhost:8787")({}, at("http://x.example/")).origin).toBe("http://localhost:8787");
  });

  test("unset in the environment, a local request's own origin is used and any other is refused", () => {
    const unset = originOf<{ ORIGIN?: string }>((env) => env.ORIGIN);
    for (const url of ["http://localhost:8787", "http://127.0.0.1:8787", "https://[::1]:8787"]) {
      expect(unset({}, at(url))).toEqual({ origin: url, local: true });
    }
    for (const url of ["https://boards.example.com", "https://localhost.example", "https://127.0.0.2", "https://x.workers.dev"]) {
      expect(() => unset({}, at(url))).toThrow(/`origin` option/);
    }
    expect(unset({ ORIGIN: "https://a.example" }, at("http://localhost"))).toEqual({ origin: "https://a.example", local: false });
  });
});
