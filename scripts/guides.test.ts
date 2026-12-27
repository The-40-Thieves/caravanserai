// The examples in the guides, taken from the pages as they are. A host
// guide's program must resolve its imports and type-check where the page says
// to save it, at the repository root. The workflow page's calls must run, in
// the page's order, and get the answers it shows, and the connect page's
// program must work a board. Those two need the release wasm build. The connect
// page's client configs must parse, and none may hold a token.

import { BoardHost } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { callTool } from "@caravanserai/core/tools";
import { loadConfig, standalonePolicy } from "@caravanserai/standalone";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { parse as parseYaml } from "yaml";

const ROOT = resolve(import.meta.dir, "..");

/** The code block a page titles `name`. */
function example(page: string, name: string): string {
  const text = readFileSync(join(ROOT, page), "utf8").replaceAll("\r\n", "\n");
  const code = new RegExp(`^\`\`\`ts ${name.replace(".", "\\.")}\\n([\\s\\S]*?)^\`\`\`$`, "m").exec(text)?.[1];
  if (code === undefined) throw new Error(`${page} has no ${name} example`);
  return code;
}

/** What TypeScript says about `code` saved as `name` at the root, under the options of `config` and with the declarations in `types`. */
function check(code: string, name: string, config: string, types: readonly string[]): string[] {
  const path = join(ROOT, config);
  const { options } = ts.parseJsonConfigFileContent(ts.readConfigFile(path, ts.sys.readFile).config, ts.sys, resolve(path, ".."), undefined, path);
  const file = join(ROOT, name).replaceAll("\\", "/");
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile } = host;
  host.fileExists = (f) => f === file || fileExists(f);
  host.readFile = (f) => (f === file ? code : readFile(f));
  const program = ts.createProgram([file, ...types.map((t) => join(ROOT, t))], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

describe("the programs in the guides", () => {
  for (const [page, name, config, types] of [
    ["docs/hosts/bun.mdx", "server.ts", "tsconfig.json", []],
    ["docs/connect.mdx", "agent.ts", "tsconfig.json", []],
    ["docs/hosts/durable-object.mdx", "main.ts", "packages/worker/tsconfig.json", ["packages/worker/test/fixture/wasm.d.ts"]],
  ] as const) {
    test(`${name} of ${page} runs from the repository root`, () => {
      const code = example(page, name);
      for (const { path } of new Bun.Transpiler({ loader: "ts" }).scanImports(code)) {
        if (path.startsWith("@caravanserai/")) expect(Bun.resolveSync(path, ROOT)).toContain("packages");
      }
      expect(check(code, name, config, types)).toEqual([]);
    }, 120_000);
  }
});

describe("the client setups on the connect page", () => {
  const PARSE: Record<string, (text: string) => unknown> = { json: JSON.parse, toml: Bun.TOML.parse, yaml: parseYaml };
  const page = readFileSync(join(ROOT, "docs/connect.mdx"), "utf8").replaceAll("\r\n", "\n");
  // Every block of the page, indented or not, as [language, title, text].
  const blocks = [...page.matchAll(/^( *)```(\S+)(.*)\n([\s\S]*?)^\1```$/gm)].map((m) => [m[2]!, m[3]!.trim(), m[4]!] as const);
  const configs = blocks.filter(([language]) => language in PARSE);

  /** Every string in `value` that is not a key. */
  const strings = (value: unknown): string[] =>
    typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

  const URL_SHOWN = /^https:\/\/boards\.example\.com\/boards\/[0-9A-HJKMNP-TV-Z]{26}\/mcp$/;
  // A variable in the syntax of some client, the placeholder, or a bare variable name.
  const TOKEN = /^(Bearer (\$\{(env:)?BOARD_(TOKEN|AUTH)\}|\{env:BOARD_TOKEN\}|REPLACE-WITH-TOKEN)|BOARD_TOKEN)$/;
  // The other strings the clients' formats need. Anything else may be a token.
  const OTHER = ["http", "remote", "*", "https://opencode.ai/config.json"];

  test("are all in a language this test reads", () => {
    expect(blocks).toHaveLength(page.match(/^ *```\S/gm)!.length);
    expect(blocks.map(([language]) => language).filter((l) => !(l in PARSE) && !["bash", "powershell", "text", "ts"].includes(l))).toEqual([]);
    expect(configs.length).toBeGreaterThan(10);
  });

  for (const [language, title, text] of configs) {
    test(`${title} (${language}) parses, names a board's MCP endpoint and holds no token`, () => {
      const found = strings(PARSE[language]!(text));
      expect(found.filter((s) => URL_SHOWN.test(s))).toHaveLength(1);
      expect(found.filter((s) => TOKEN.test(s))).toHaveLength(1);
      expect(found.filter((s) => !URL_SHOWN.test(s) && !TOKEN.test(s) && !OTHER.includes(s))).toEqual([]);
    });
  }
});

const WASM = join(ROOT, "target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm");
if (!existsSync(WASM) && process.env.CI) throw new Error(`wasm module missing at ${WASM}`);

/** The write the workflow page shows held for approval, and the reference it shows for it. */
const HELD = { message_id: "docs-14.completed", ref: "publish-docs-14" };

describe.skipIf(!existsSync(WASM))("the workflow guide", () => {
  test("every call runs and gets the answer the page shows", async () => {
    const page = readFileSync(join(ROOT, "docs/workflows.mdx"), "utf8").replaceAll("\r\n", "\n");
    const blocks = [...page.matchAll(/^```json (.+)\n([\s\S]*?)^```$/gm)].map((m) => ({ title: m[1]!, json: m[2]! }));
    // A block with no title, or another language, would be skipped unseen.
    expect(blocks).toHaveLength(page.match(/^```\w/gm)!.length);

    let now = Date.now();
    const config = loadConfig(blocks.shift()!.json);
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-guide-"));
    let host: BoardHost | undefined;
    try {
      // The page's own policy, under the default limits. Its gate never holds
      // a write, so this host's holds one, the first time it is asked.
      const asked: unknown[] = [];
      const policy = () => {
        const page = standalonePolicy(config, { now: () => now });
        const approve: typeof page.approve = (stored) => {
          if ((stored as { message_id?: unknown }).message_id === HELD.message_id && asked.push(stored) === 1) return { approval: "hold", ref: HELD.ref };
          return page.approve(stored);
        };
        return { ...page, approve };
      };
      host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy });
      // What the page writes for the board and an epoch, and what they are here.
      const actual: Record<string, string> = { "01JF3Q2Z8X5V7W9Y0A1B2C3D4E": (await host.create()).board };
      const parse = (json: string) => JSON.parse(json.replace(/[0-9A-HJKMNP-TV-Z]{26}/g, (id) => actual[id] ?? id));
      let calls = 0;
      while (blocks.length > 0) {
        const { title, json } = blocks.shift()!;
        const [, agent, tool] = /^(\w+) calls (\w+)$/.exec(title) ?? [];
        if (!agent || !tool) throw new Error(`"${title}" is not a call`);
        now += tool === "heartbeat" ? 200_000 : 1000; // the page says to wait a third of the lease
        const result = await callTool(host, agent, tool, parse(json));
        const shown = ["Answer", "Refused"].includes(blocks[0]?.title ?? "") ? blocks.shift()! : undefined;
        const at = `${title} (${JSON.parse(json).message_id ?? JSON.parse(json).envelope?.message_id ?? "read"})`;
        expect([at, result.isError === true, result.structuredContent]).toEqual([at, shown?.title === "Refused", expect.anything()]);
        if (shown) {
          const { epoch } = JSON.parse(shown.json);
          if (epoch) actual[epoch] = (result.structuredContent as { epoch: string }).epoch;
          expect(result.structuredContent as object).toMatchObject(parse(shown.json));
        }
        calls++;
      }
      expect(calls).toBeGreaterThan(20);
      // The held write was held, and then repeated as it was.
      expect(asked).toHaveLength(2);
      expect(asked[1]).toEqual(asked[0]);
    } finally {
      await host?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.skipIf(!existsSync(WASM))("the program on the connect page", () => {
  const TOKENS: Record<string, string> = { "token-of-bob": "bob" };
  const edge = (subject: string, action: string, resource: string) => ({ subject, action: `send:${action}`, resource });
  const config = {
    edges: [
      edge("alice", "assign", "bob"),
      edge("alice", "message", "bob"),
      edge("alice", "card.create", "@board"),
      edge("alice", "card.notify", "carol"),
      edge("bob", "card.claim", "@board"),
      edge("bob", "card.transition", "@board"),
    ],
  };
  let dir: string;
  let host: BoardHost;
  let server: ReturnType<typeof Bun.serve>;
  let board: string;
  /** The arguments of every write the server got, by message ID. */
  const writes = new Map<string, string[]>();
  /** Whether the first answer to every write is lost, after the board has it. */
  let lossy = true;
  /** How many calls the board refused for their rate. */
  let limited = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-agent-"));
    host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: () => standalonePolicy(config) });
    board = (await host.create()).board;
    const handle = mcpHandler({ host, board, authenticate: (token) => TOKENS[token] });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const args = req.method === "POST" ? ((await req.clone().json()) as { params?: { arguments?: Json } }).params?.arguments : undefined;
        const answer = await handle(req);
        const id = (args?.message_id ?? (args?.envelope as Json | undefined)?.message_id) as string | undefined;
        if ((await answer.clone().text()).includes("rate_limited")) limited++;
        if (id === undefined) return answer;
        const sent = [...(writes.get(id) ?? []), JSON.stringify(args)];
        writes.set(id, sent);
        return lossy && sent.length === 1 ? new Response("lost", { status: 502 }) : answer;
      },
    });
  });

  afterAll(async () => {
    server?.stop(true);
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  type Json = Record<string, unknown>;

  /** Run the page's program once, as if it were saved at the repository root. */
  async function run(token: string) {
    const agent = Bun.spawn([process.execPath, "-e", example("docs/connect.mdx", "agent.ts")], {
      cwd: ROOT,
      env: { ...process.env, BOARD_URL: `http://127.0.0.1:${server.port}/boards/${board}/mcp`, BOARD: board, BOARD_TOKEN: token },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [code, out, err] = await Promise.all([agent.exited, new Response(agent.stdout).text(), new Response(agent.stderr).text()]);
    return { code, out, err };
  }

  async function as(agent: string, tool: string, args: Json): Promise<Json> {
    const { isError, structuredContent } = await callTool(host, agent, tool, args);
    if (isError) throw new Error(JSON.stringify(structuredContent));
    return structuredContent;
  }

  const send = (message_id: string, recipient: string, kind: string, rest: Json) =>
    as("alice", "send", { envelope: { v: 1, board, message_id, recipient, kind, ...rest } });

  test("answers its assigns and finishes a card, though every write's first answer is lost", async () => {
    await send("a1", "bob", "assign", { payload: { task: "Count the pages." } });
    await send("a2", "bob", "assign", { payload: { task: "Count the images." } });
    await send("a2.cancel", "bob", "cancel", { payload: { target: "a2" } });
    await send("c1", "@board", "card.create", { card: { id: "docs-1" }, payload: { title: "Fix a link", body: { page: "concepts" } } });
    await send("c2", "@board", "card.create", { card: { id: "docs-2" }, payload: { title: "Add a table", reviewer: "carol" } });

    expect(await run("token-of-bob")).toMatchObject({ code: 0, err: "" });
    expect(await as("alice", "get_card", { board, card_id: "docs-1" })).toMatchObject({ state: "completed", lease_epoch: 1 });
    const { items } = (await as("alice", "inbox", { board })) as { items: { envelope: Json }[] };
    expect(items.filter((i) => i.envelope.kind === "result").map((i) => i.envelope)).toMatchObject([
      { reply_to: "a1", payload: { status: "completed" } },
      { reply_to: "a2", payload: { status: "canceled" } },
    ]);
    expect(await as("bob", "inbox", { board })).toMatchObject({ items: [] });

    // The next card has a reviewer, so it goes to review. Then there is no work.
    expect(await run("token-of-bob")).toMatchObject({ code: 0, err: "" });
    expect(await as("carol", "get_card", { board, card_id: "docs-2" })).toMatchObject({ state: "input-required", awaiting: "review" });
    expect(await run("token-of-bob")).toMatchObject({ code: 0, err: "" });

    // Two results, two claims and two transitions, each sent twice as it was.
    expect([...writes.values()].map((sent) => [sent.length, new Set(sent).size])).toEqual(Array(6).fill([2, 1]));
  }, 120_000);

  test("sees a cancel that the first read of the inbox did not reach", async () => {
    const page = async () => ((await as("bob", "inbox", { board, limit: 200 })) as { items: { envelope: Json }[] }).items.map((i) => i.envelope.message_id);
    const text = "x".repeat(60_000);
    await send("b1", "bob", "assign", { payload: { text } });
    await send("b2", "bob", "assign", { payload: { task: "Count the tables." } });
    // Fill the answer up to its size limit, so that the cancel is past its end.
    let sent = 2;
    while ((await page()).length === sent) await send(`b.note.${sent++}`, "bob", "message", { payload: { text } });
    await send("b2.cancel", "bob", "cancel", { payload: { target: "b2" } });
    expect(await page()).toContain("b2");
    expect(await page()).not.toContain("b2.cancel");

    expect(await run("token-of-bob")).toMatchObject({ code: 0, err: "" });
    const { items } = (await as("alice", "inbox", { board, limit: 200 })) as { items: { envelope: Json }[] };
    expect(items.map((i) => i.envelope).filter((e) => e.kind === "result" && /^b/.test(e.reply_to as string))).toMatchObject([
      { reply_to: "b1", payload: { status: "completed" } },
      { reply_to: "b2", payload: { status: "canceled" } },
    ]);
    expect(await page()).toEqual([]);
  }, 120_000);

  test("works through more assigns than the read limit lets it answer at once", async () => {
    for (let n = 0; n < 40; n++) await send(`many.${n}`, "bob", "assign", { payload: { n } });
    // With no answer lost, the program does not pause between its calls.
    lossy = false;
    try {
      expect(await run("token-of-bob")).toMatchObject({ code: 0, err: "" });
    } finally {
      lossy = true;
    }
    const { items } = (await as("alice", "inbox", { board, limit: 200 })) as { items: { envelope: Json }[] };
    const done = items.filter((i) => i.envelope.kind === "result" && /^many/.test(i.envelope.reply_to as string));
    expect(done).toHaveLength(40);
    expect(limited).toBeGreaterThan(0);
  }, 120_000);

  test("exits with an error when the token is wrong", async () => {
    const { code, err } = await run("not-a-token");
    expect(code).not.toBe(0);
    expect(err).toContain("unauthenticated");
    expect(err).not.toContain("not-a-token");
  }, 60_000);
});
