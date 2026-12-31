// The settings and limits of the example: what they accept, what they refuse,
// and that the examples in the guide load.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { counts, parseBoards, parseEdges, parseOrigin, parsePeople } from "../src/config";
import { fits, networkOf, REGISTRATION_BYTES } from "../src/limits";

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");

describe("PEOPLE", () => {
  test("an empty list is a good one", () => {
    expect(parsePeople([])).toEqual([]);
  });

  for (const [what, value, path] of [
    ["no list", {}, "PEOPLE:"],
    ["nothing", undefined, "PEOPLE:"],
    ["an entry that is no object", [1], "PEOPLE[0]:"],
    ["an unknown member", [{ github_id: 1, agents: ["a"], agent: "b" }], "PEOPLE[0].agent:"],
    ["a name in place of the number", [{ github_id: "octocat", agents: ["a"] }], "PEOPLE[0].github_id:"],
    ["a number that is not whole", [{ github_id: 1.5, agents: ["a"] }], "PEOPLE[0].github_id:"],
    ["zero", [{ github_id: 0, agents: ["a"] }], "PEOPLE[0].github_id:"],
    ["one account twice", [{ github_id: 1, agents: ["a"] }, { github_id: 1, agents: ["b"] }], "PEOPLE[1].github_id:"],
    ["no agents", [{ github_id: 1, agents: [] }], "PEOPLE[0].agents:"],
    ["a bad agent ID", [{ github_id: 1, agents: ["a|b"] }], "PEOPLE[0].agents[0]:"],
    ["the board's own name", [{ github_id: 1, agents: ["@board"] }], "PEOPLE[0].agents[0]:"],
    ["one agent twice", [{ github_id: 1, agents: ["a", "a"] }], "PEOPLE[0].agents[1]:"],
    ["one agent for two people", [{ github_id: 1, agents: ["a"] }, { github_id: 2, agents: ["a"] }], "PEOPLE[1].agents[0]:"],
    ["a time in seconds", [{ github_id: 1, agents: ["a"], signed_in_after: 1_798_502_400 }], "PEOPLE[0].signed_in_after:"],
  ] as const) {
    test(`refuses ${what}`, () => {
      let message = "";
      try {
        parsePeople(value);
      } catch (e) {
        message = String((e as Error).message);
      }
      expect(message).toStartWith(path);
    });
  }

  test("a sign-in counts while the person is listed, the agent is theirs and it is recent enough", () => {
    const people = parsePeople([{ github_id: 1, agents: ["a"], signed_in_after: 1_800_000_000_000 }, { github_id: 2, agents: ["b"] }]);
    const signIn = { github_id: 1, agent: "a", signed_in_at: 1_800_000_000_000 };
    expect(counts(people, signIn)).toBe(true);
    expect(counts(people, { ...signIn, signed_in_at: signIn.signed_in_at - 1 })).toBe(false);
    expect(counts(people, { ...signIn, agent: "b" })).toBe(false);
    expect(counts(people, { ...signIn, github_id: 3 })).toBe(false);
    expect(counts([], signIn)).toBe(false);
  });
});

test("ORIGIN is an origin as browsers write it, https unless it is this machine", () => {
  for (const good of ["https://boards.example.com", "https://boards.example.com:8443", "http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787"]) {
    expect(parseOrigin(good)).toBe(good);
  }
  for (const bad of [
    undefined, "", "boards.example.com", "https://boards.example.com/", "http://127.0.0.1:8787/", "https://boards.example.com/mcp", "https://boards.example.com:443",
    "https://Boards.example.com", "http://boards.example.com", "ftp://boards.example.com", "https://me@boards.example.com", " https://boards.example.com",
  ]) {
    expect(() => parseOrigin(bad)).toThrow(/^ORIGIN: must be like/);
  }
});

test("the limit on requests counts an IPv6 network as one", () => {
  expect(networkOf("192.0.2.7")).toBe("192.0.2.7");
  expect(networkOf("")).toBe("");
  for (const same of ["2001:db8:1:2::", "2001:db8:1:2::7", "2001:DB8:1:2:ffff:ffff:ffff:ffff", "2001:0db8:0001:0002::1:2"]) expect(networkOf(same)).toBe("2001:db8:1:2::/64");
  expect(networkOf("2001:db8:1:3::7")).toBe("2001:db8:1:3::/64");
  expect(networkOf("2001:db8::7")).toBe("2001:db8:0:0::/64");
  expect(networkOf("::1")).toBe("0:0:0:0::/64");
  // An IPv4 address in the form of an IPv6 one is that address, and no network with all the others.
  for (const same of ["::ffff:192.0.2.7", "::FFFF:c000:207", "0:0:0:0:0:ffff:192.0.2.7"]) expect(networkOf(same)).toBe("192.0.2.7");
  expect(networkOf("::ffff:192.0.2.8")).toBe("192.0.2.8");
  expect(networkOf("64:ff9b::192.0.2.7")).toBe("64:ff9b:0:0::/64");
});

test("the size of a registration is counted in bytes", () => {
  const around = JSON.stringify({ client_name: "" }).length;
  expect(fits({ client_name: "a".repeat(REGISTRATION_BYTES - around) })).toBe(true);
  expect(fits({ client_name: "a".repeat(REGISTRATION_BYTES - around + 1) })).toBe(false);
  expect(fits({ client_name: "\u00e9".repeat(REGISTRATION_BYTES / 2) })).toBe(false);
});

test("BOARDS takes a name and a board ID for each board", () => {
  expect(parseBoards({ team: BOARD })).toEqual(new Map([[BOARD, "team"]]));
  for (const bad of [undefined, [], {}, { "two words": BOARD }, { team: "team" }, { team: 1 }, { team: BOARD, other: BOARD }]) {
    expect(() => parseBoards(bad)).toThrow(/^BOARDS/);
  }
});

test("the config as it is in the repository admits nobody and names no board", () => {
  const { vars } = Bun.JSONC.parse(read("../wrangler.jsonc")) as { vars: Record<string, unknown> };
  expect(() => parseOrigin(vars.ORIGIN)).toThrow("ORIGIN");
  expect(parsePeople(vars.PEOPLE)).toEqual([]);
  expect(parseEdges(vars.EDGES)).toEqual({ edges: [] });
  expect(() => parseBoards(vars.BOARDS)).toThrow("BOARDS.team: must be a board ID");
});

test("the lists in the guide load, and each of their agents has a person", () => {
  const shown = /^```jsonc wrangler\.jsonc\n([\s\S]*?)^```$/m.exec(read("../../../docs/sign-in.mdx"))![1]!;
  const vars = Bun.JSONC.parse(`{${shown}}`) as Record<string, unknown>;
  // What the page shows stands in the example's config too, so that its names are the real ones.
  const { vars: own } = Bun.JSONC.parse(read("../wrangler.jsonc")) as { vars: Record<string, unknown> };
  expect(Object.keys(vars)).toEqual(Object.keys(own));
  expect(parseOrigin(vars.ORIGIN)).toStartWith("https://");
  expect([...parseBoards(vars.BOARDS).values()]).toEqual(["team"]);
  const people = parsePeople(vars.PEOPLE);
  expect(people.length).toBeGreaterThan(1);
  const agents = people.flatMap((person) => person.agents);
  const { edges } = parseEdges(vars.EDGES);
  expect(edges.length).toBeGreaterThan(0);
  for (const { subject, resource } of edges) {
    expect(agents).toContain(subject);
    if (resource !== "@board") expect(agents).toContain(resource);
  }
});

test("the guide starts the local trial as the package does", () => {
  const { scripts } = JSON.parse(read("../package.json")) as { scripts: { dev: string } };
  expect(/^cd examples\/sign-in\nbunx (wrangler dev.*)$/m.exec(read("../../../docs/sign-in.mdx"))?.[1]).toBe(scripts.dev);
});
