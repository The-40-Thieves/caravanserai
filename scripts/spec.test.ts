// The spec and the design documents, against themselves and the code: every
// link between them must resolve, the frame protocol the spec names must be the
// one the daemon speaks, and the schemas must be closed and open where
// spec/v1.md section 15 says.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8").replaceAll("\r\n", "\n");

type Schema = { [name: string]: unknown };
const schema = (name: string) => JSON.parse(read(`spec/schemas/${name}.schema.json`)) as Schema;

/** The anchors GitHub gives the headings of a page. */
function anchors(page: string): Set<string> {
  const prose = page.replace(/^```[\s\S]*?^```$/gm, "");
  return new Set(
    [...prose.matchAll(/^#+ (.+)$/gm)].map(([, heading]) =>
      heading!
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_ -]/gu, "")
        .replaceAll(" ", "-"),
    ),
  );
}

/** The text of a section of the spec, from its heading to the next one. */
function section(number: string): string {
  const text = new RegExp(`^#+ ${number.replaceAll(".", "\\.")}\\.? [\\s\\S]*?(?=^#+ )`, "m").exec(read("spec/v1.md"))?.[0];
  if (text === undefined) throw new Error(`the spec has no section ${number}`);
  return text;
}

const PAGES = [
  "spec/v1.md",
  "spec/vectors/README.md",
  ...["spec/drafts", "design"].flatMap((dir) =>
    existsSync(join(ROOT, dir)) ? readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".md")).map((f) => `${dir}/${f}`) : [],
  ),
];

describe("links", () => {
  for (const page of PAGES) {
    test(`every relative link in ${page} resolves`, () => {
      const broken = [...read(page).matchAll(/\]\(([^)\s]+)\)/g)]
        .map(([, target]) => target!)
        .filter((target) => !/^[a-z]+:/.test(target))
        .filter((target) => {
          const [path = "", anchor] = target.split("#");
          const file = path === "" ? page : join(dirname(page), path);
          return !existsSync(join(ROOT, file)) || (anchor !== undefined && !anchors(read(file)).has(anchor));
        });
      expect(broken).toEqual([]);
    });
  }
});

test("section 12.5 names the protocol the daemon speaks over iroh", () => {
  const alpn = /pub const ALPN: &\[u8\] = b"([^"]+)";/.exec(read("crates/daemon/src/federation/mod.rs"))?.[1];
  expect(alpn).toBeDefined();
  expect(section("12.5")).toContain(`(ALPN) \`${alpn}\``);
});

/** The first cell of each row of the table in a section of the spec. */
function firstCells(number: string): string[] {
  const [, , ...rows] = section(number).match(/^\|.*\|$/gm) ?? [];
  return rows.map((row) => row.split("|")[1]!.trim());
}

/**
 * The paths of the objects in `s` that take a member it does not name. A `$ref`
 * is not followed: what it names is looked at where it is defined.
 */
function openObjects(s: Schema, path: string): string[] {
  const below = Object.entries((s.properties ?? {}) as Record<string, Schema>).flatMap(([name, p]) => openObjects(p, `${path}/${name}`));
  if (s.items !== undefined) below.push(...openObjects(s.items as Schema, `${path}[]`));
  if (s.type !== "object" || s.additionalProperties === false) return below;
  const variants = (s.oneOf ?? s.anyOf) as Schema[] | undefined;
  if (variants !== undefined) return [...below, ...variants.flatMap((v) => openObjects(v, path))];
  return [path, ...below];
}

describe("the schemas follow section 15", () => {
  const inbox = (schema("tools").$defs as Record<string, Schema>).inbox_output!;
  const envelopes = schema("envelope").oneOf as { properties: { kind: { const?: string; enum?: string[] } } }[];
  const bodies = (schema("federation").allOf as { if: any; then: any }[]).map((c) => ({
    type: c.if.properties.type.const as string,
    body: c.then.properties.body as Schema,
  }));

  /** Each row of 15.1, and the objects in its schemas that are not closed. */
  const closed: Record<string, () => string[]> = {
    Envelope: () => envelopes.flatMap((v) => openObjects(v as Schema, v.properties.kind.const ?? "agent kinds")),
    Receipt: () => openObjects(schema("receipt"), "receipt"),
    "Home record": () => openObjects(schema("home-record"), "home record"),
    // It has no schema: the test below reads the code.
    "Move export": () => [],
    Frame: () => [
      ...openObjects(schema("federation"), "frame"),
      ...bodies.flatMap(({ type, body }) => openObjects(body, `${type} body`)),
    ],
    "Wake event": () => openObjects(schema("wake-event"), "wake event"),
    "A page of `inbox`": () => openObjects(inbox, "inbox"),
    "Error codes": () => openObjects(schema("error"), "error"),
  };
  /**
   * Free-form JSON (section 3.4), `details` (15.2), a body whose shape its
   * frame's `type` decides, and what the home checks and answers, where a
   * frame that is dropped would get no answer (section 12.5 check 1).
   */
  const free: Record<string, string[]> = {
    Envelope: ["agent kinds/payload", "card.create/payload/body"],
    Frame: ["frame/body", "forward body/envelope", "query body/args"],
    "Error codes": ["error/details"],
  };

  test("15.1 lists what the tests here hold closed, and nothing else", () => {
    const names = Object.keys(closed);
    expect(firstCells("15.1").map((cell) => names.find((name) => cell.startsWith(name)) ?? cell)).toEqual(names);
  });

  for (const [name, objects] of Object.entries(closed)) {
    test(`no object in the schema takes another member: ${name}`, () => {
      expect(objects()).toEqual(free[name] ?? []);
    });
  }

  test("every type of frame has a closed body", () => {
    const types = (schema("federation").properties as { type: { enum: string[] } }).type.enum;
    expect(bodies.map((b) => b.type).sort()).toEqual([...types].sort());
  });

  test("a query frame takes an argument the schema does not know, but none that is nested", () => {
    const [agent] = bodies.find((b) => b.type === "query")!.body.oneOf as { properties: { args: Schema } }[];
    expect(agent!.properties.args.additionalProperties).toEqual({ not: { type: ["object", "array"] } });
  });

  test("a query frame takes the name of a tool added later, as section 12.5 and the core do", () => {
    const [agent] = bodies.find((b) => b.type === "query")!.body.oneOf as { properties: { tool: { pattern: string; not: { enum: string[] } } } }[];
    const { pattern, not } = agent!.properties.tool;
    const [, chars, longest] = /^\^(\[.+\])\{1,(\d+)\}\$$/.exec(pattern)!;
    for (const number of ["12.5", "15.2"]) expect(section(number)).toContain(`1 to ${longest} characters from \`${chars}\``);
    const core = read("crates/core/src/federation.rs");
    expect(core).toContain(`const MAX_TOOL_NAME: usize = ${longest};`);
    const forwarded = /const FORWARDED_TOOLS: \[&str; \d+\] = \[([^\]]+)\];/.exec(core)?.[1] ?? "";
    expect(not.enum).toEqual(["home", ...[...forwarded.matchAll(/"(\w+)"/g)].map((m) => m[1]!)]);
    // Every tool of this version crosses as one or the other.
    const name = new RegExp(pattern);
    const tools = Object.keys((JSON.parse(read("spec/tool-text.json")) as { tools: Schema }).tools);
    const queried = tools.filter((t) => name.test(t) && !not.enum.includes(t));
    expect(queried.sort()).toEqual(["ack", "get_card", "inbox", "list_cards", "ready", "whoami"]);
  });

  test("a move export has the members section 12.4 signs, and `sig`", () => {
    const members = /const EXPORT_MEMBERS: \[&str; \d+\] = \[([^\]]+)\];/.exec(read("crates/core/src/home.rs"))?.[1];
    expect(members).toBeDefined();
    const signed = /`"caravanserai\/1 export\\n"` followed by the canonical bytes of `\{ ([^}]+) \}`/.exec(section("12.4"))?.[1];
    expect(`${signed}, "sig"`).toBe(members!);
  });

  test("an advertised output is the tool's output, less what is inside an envelope", () => {
    const defs = schema("tools").$defs as Record<string, any>;
    const advertised = defs.inbox_output_advertised;
    const expected = structuredClone(defs.inbox_output);
    expected.properties.items.items.properties.envelope = advertised.properties.items.items.properties.envelope;
    expect(advertised).toEqual(expected);
    // It names no member, so it takes whatever the full schema takes.
    expect(Object.keys(advertised.properties.items.items.properties.envelope).sort()).toEqual(["description", "type"]);
    expect(Object.keys(defs).filter((name) => name.endsWith("_output_advertised"))).toEqual(["inbox_output_advertised"]);
  });

  test("the short refusal takes all that the error schema takes", () => {
    const { refusal } = schema("tools").$defs as Record<string, any>;
    const full = schema("error") as Record<string, any>;
    expect(Object.keys(refusal).sort()).toEqual(["description", "properties", "required", "type"]);
    expect(refusal.required).toEqual(full.required);
    expect(refusal.properties).toEqual({ error: { type: "string" }, message: { type: "string" }, details: { type: "object" } });
    expect(Object.keys(refusal.properties)).toEqual(Object.keys(full.properties));
  });

  test("every error code has one class of retry, the same in the table, the spec and the docs", () => {
    const text = read("spec/error-retry.json");
    const { codes, unless } = JSON.parse(text) as { codes: Record<string, string>; unless: Schema };
    const { error } = schema("error").properties as { error: { enum: string[] } };
    expect(Object.keys(codes).sort()).toEqual([...error.enum].sort());
    // JSON.parse keeps the last of two members with one name, and says nothing.
    const block = /"codes": \{([^}]*)\}/.exec(text)![1]!;
    expect([...block.matchAll(/"(\w+)":/g)]).toHaveLength(Object.keys(codes).length);
    expect([...new Set(Object.values(codes))].sort()).toEqual(["changed", "no", "same"]);

    const docs = /^## Codes$[\s\S]*?(?=^## )/m.exec(read("docs/reference/errors.mdx"))![0];
    for (const table of [section("10"), docs]) {
      const [head, , ...rows] = table.match(/^\|.*\|$/gm)!.map((row) => row.split("|").slice(1, -1).map((cell) => cell.trim()));
      const at = head!.indexOf("Retry");
      const shown = rows.map((row) => [row[0]!.replaceAll("`", ""), /^`(\w+)`(, see below)?$/.exec(row[at] ?? "")] as const);
      expect(Object.fromEntries(shown.map(([code, cell]) => [code, cell?.[1]]))).toEqual(codes);
      expect(shown.filter(([, cell]) => cell?.[2]).map(([code]) => code).sort()).toEqual(Object.keys(unless).sort());
    }
  });

  // An agent that reads only one of them must not give up a call that may still pass.
  test("the spec, the docs and the server instructions say when a call with `no` may be sent again", () => {
    const bullet = (text: string) => /^- `no`: .*(?:\n {2}- .*)*/m.exec(text)![0];
    const entries = [...bullet(section("10")).matchAll(/^ {2}- (.*?):/gm)].map(([, entry]) => [...entry!.matchAll(/`(\w+)`/g)].map((m) => m[1]!));
    expect(entries).toEqual([["moved"], ["rate_limited", "limit", "stored_bytes", "stored_bytes_per_sender"], ["stale_lease"]]);
    expect(bullet(section("10"))).toContain("Three entries do:");
    const docs = bullet(read("docs/reference/errors.mdx"));
    for (const name of ["moved", "stored_bytes", "stored_bytes_per_sender", "stale_lease"]) expect(docs).toContain(`\`${name}\``);
    // `stale_lease` is not here: an agent that has read no more than this stops work.
    const instructions = (JSON.parse(read("spec/tool-text.json")) as { instructions: string[] }).instructions.join("\n");
    for (const name of ["moved", "stored_bytes"]) expect(instructions).toMatch(new RegExp(`\`${name}\`[^(.]*\\([^)]+\\)`));
  });

  test("the exceptions to a code's class of retry name values that exist", () => {
    const { codes, unless } = JSON.parse(read("spec/error-retry.json")) as { codes: Record<string, string>; unless: Record<string, Record<string, Record<string, string>>> };
    for (const [code, members] of Object.entries(unless)) {
      for (const other of Object.values(members).flatMap((values) => Object.values(values))) {
        expect(["same", "changed", "no"].filter((c) => c !== codes[code])).toContain(other);
      }
    }
    const reasons = /`reason`: ([^|]+)/.exec(section("10"))![1]!;
    for (const reason of Object.keys(unless.invalid_reply!.reason!)) expect(reasons).toContain(`\`${reason}\``);
    const { terminal_status } = schema("common").$defs as { terminal_status: { enum: string[] } };
    expect(Object.keys(unless.illegal_transition!.from!)).toEqual(terminal_status.enum);
    const admission = read("packages/core/src/admission.ts");
    for (const limit of Object.keys(unless.rate_limited!.limit!)) expect(admission).toContain(`limit: "${limit}"`);
    const gate = /^\| Approval gate \|.*$/m.exec(section("14"))![0];
    expect([...gate.matchAll(/`(\w+_\w+)`/g)].map((m) => m[1]!)).toEqual(Object.keys(unless.approval_denied!.limit!));
  });

  test("the error codes are the ones in the core", () => {
    const { error } = schema("error").properties as { error: { enum: string[] } };
    const table = /pub const CODES: [^=]+= \[([\s\S]*?)\n\];/.exec(read("crates/core/src/error.rs"))?.[1] ?? "";
    expect([...error.enum].sort()).toEqual([...table.matchAll(/\("(\w+)", \d+\)/g)].map((m) => m[1]!).sort());
  });

  test("15.2 lists what may be added", () => {
    const open = firstCells("15.2");
    const rows = [/tool that only reads/, /optional argument/, /output of `ready`, `get_card`, `ack`, `list_cards` or `whoami`/, /error's `details`/, /board ticket/];
    expect(open).toHaveLength(rows.length);
    rows.forEach((row, i) => expect(open[i]).toMatch(row));
  });

  test("version 1 has no co-signature schema", () => {
    expect(readdirSync(join(ROOT, "spec/schemas")).filter((f) => f.includes("cosig"))).toEqual([]);
  });
});
