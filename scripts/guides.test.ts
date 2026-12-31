// The examples in the guides, taken from the pages as they are. A host
// guide's program, and the sign-in guide's, must resolve its imports and
// type-check where the page says to save it, at the repository root. The
// workflow page's calls must run, in the page's order, and get the answers it
// shows, and the connect page's program must work a board. Those two need the
// release wasm build. The connect page's client configs must parse, none may
// hold a token, those that `agent add --client` prints must be the same there,
// and the one that starts a local command must reach a board. The command line page must show
// commands, options and files that the command takes, and the standalone page a
// revocation list that loads.

import { BoardHost } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { callTool, TOOL_DEFINITIONS } from "@caravanserai/core/tools";
import { hashToken, loadConfig, loadRevocations, loadTokens, standalonePolicy } from "@caravanserai/standalone";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { choose, parse as parseArgs } from "../packages/cli/src/args";
import { CLIENTS, setVariable } from "../packages/cli/src/clients";
import { STARTER_POLICY } from "../packages/cli/src/commands/init";
import { COMMANDS } from "../packages/cli/src/main";
import { parseSettings } from "../packages/cli/src/setup";
import { NODE } from "../packages/cli/test/node";
import { inputCheck } from "../packages/conformance/src/schemas";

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
    ["docs/hosts/durable-object.mdx", "stored.ts", "packages/worker/tsconfig.json", ["packages/worker/test/fixture/wasm.d.ts"]],
    ["docs/sign-in.mdx", "access.ts", "packages/worker/tsconfig.json", ["packages/worker/test/fixture/wasm.d.ts"]],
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

describe("the command line page", () => {
  const read = (page: string) => readFileSync(join(ROOT, page), "utf8").replaceAll("\r\n", "\n");
  const page = read("docs/cli.mdx");
  const block = (text: string, title: string) => new RegExp(`^ *\`\`\`json ${title}\\n([\\s\\S]*?)^ *\`\`\`$`, "m").exec(text)![1]!;

  test("shows only commands that the command takes, and each of them", () => {
    const shown = [...page.matchAll(/^ *bun packages\/cli\/src\/main\.ts (.*)$/gm)].map((m) => {
      const chosen = choose(COMMANDS, m[1]!.split(" ").filter(Boolean));
      if ("help" in chosen) throw new Error(`no command in ${m[0]}`);
      expect(parseArgs(chosen.command, chosen.rest)).not.toBe("help");
      return chosen.command.name;
    });
    expect([...new Set(shown)].sort()).toEqual(COMMANDS.map((c) => c.name).sort());
  });

  test("lists every option", () => {
    const listed = [...page.matchAll(/^\| `([\w ]+)` \| `--([\w-]+)[^`]*` \|/gm)].map((m) => `${m[1]} ${m[2]}`);
    expect(listed).toEqual(COMMANDS.flatMap((c) => Object.keys(c.options).map((option) => `${c.name} ${option}`)));
  });

  test("names the clients that --client takes, in their order", () => {
    const row = /^\| `agent add` \| `--client <name>` \| (.*) \|$/m.exec(page)![1]!;
    expect([...row.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)).toEqual(CLIENTS.map(({ name }) => name));
  });

  test("lists the options of caravanserai-stdio, as its help does", () => {
    const { stdout } = Bun.spawnSync([process.execPath, join(ROOT, "packages/cli/src/stdio/main.ts"), "--help"]);
    const options = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]);
    const listed = options(page, /^\| `(--[\w-]+ <\w+>)` \|/gm);
    expect(listed).toEqual(options(stdout.toString(), /^  (--[\w-]+ <\w+>)/gm));
    expect(listed.length).toBeGreaterThan(0);
  }, 60_000);

  test("shows files that load, and the policy that init writes is the Bun guide's", () => {
    expect(parseSettings(block(page, "server.json"))).toEqual({ url: "https://boards.example.com" });
    expect(loadTokens(block(page, "tokens.json").replace(/<[^>]+>/, "0".repeat(64)))).toMatchObject([{ agent: "alice" }]);
    const guide = /Save it as `board\.json`:\n *```json\n([\s\S]*?)^ *```$/m.exec(read("docs/hosts/bun.mdx"))![1]!;
    expect(loadConfig(guide)).toEqual(STARTER_POLICY);
  });
});

test("the revocation list on the standalone page loads, with a rule of each kind", () => {
  const page = readFileSync(join(ROOT, "docs/standalone.mdx"), "utf8").replaceAll("\r\n", "\n");
  const list = /^```json revoked\.json\n([\s\S]*?)^```$/m.exec(page)![1]!;
  expect(loadRevocations(list.replace(/<[^>]+>/, "0".repeat(64)))).toEqual([
    { agent: "alice", issued_before: expect.any(Number) },
    { jwt_sha256: "0".repeat(64) },
  ]);
});

/** The stdio command, as the connect page names it. */
const STDIO_SHOWN = "/full/path/to/caravanserai/packages/cli/src/stdio/main.ts";

describe("the client setups on the connect page", () => {
  const PARSE: Record<string, (text: string) => unknown> = { json: JSON.parse, toml: Bun.TOML.parse, yaml: parseYaml };
  const page = readFileSync(join(ROOT, "docs/connect.mdx"), "utf8").replaceAll("\r\n", "\n");
  // Every block of the page as [language, title, text], without the indent it has in a tab.
  const blocks = [...page.matchAll(/^( *)```(\S+)(.*)\n([\s\S]*?)^\1```$/gm)].map((m) => [m[2]!, m[3]!.trim(), m[4]!.replace(new RegExp(`^${m[1]}`, "gm"), "")] as const);
  const configs = blocks.filter(([language]) => language in PARSE);

  /** Every string in `value` that is not a key. */
  const strings = (value: unknown): string[] =>
    typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

  const URL_SHOWN = /^https:\/\/boards\.example\.com\/boards\/[0-9A-HJKMNP-TV-Z]{26}\/mcp$/;
  // A variable in the syntax of some client, the placeholder, a bare variable name, or a token file.
  const TOKEN = /^(Bearer (\$\{(env:)?BOARD_(TOKEN|AUTH)\}|\{env:BOARD_TOKEN\}|REPLACE-WITH-TOKEN)|BOARD_TOKEN|\/full\/path\/to\/alice\.token)$/;
  // The other strings the clients' formats need. Anything else may be a token.
  const OTHER = ["http", "remote", "*", "https://opencode.ai/config.json", "node", "--token-file", STDIO_SHOWN];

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
      // Only the number, as a failure prints what it is given and that may be a token.
      expect(found.filter((s) => !URL_SHOWN.test(s) && !TOKEN.test(s) && !OTHER.includes(s)).length).toBe(0);
    });
  }

  // `agent add --client` prints from packages/cli/src/clients.ts, so a change to one of them is a change to both.
  const SHOWN = { url: "https://boards.example.com/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E/mcp", tokenFile: "/full/path/to/alice.token", stdio: STDIO_SHOWN };
  const firstLine = ([language, title]: (typeof blocks)[number]) => `${language} ${title}`.trim();

  for (const client of CLIENTS) {
    test(`of ${client.name} is what agent add prints`, () => {
      if (client.name === "codex") {
        const commands = blocks.filter((block) => firstLine(block) === client.block && block[2].startsWith("codex mcp add"));
        // The page has it on several lines.
        expect(commands.map(([, , text]) => text.replace(/ *\\\n */g, " "))).toEqual([`${client.setup(SHOWN)}\n`]);
        return;
      }
      expect(blocks.filter((block) => firstLine(block) === client.block).map(([, , text]) => text)).toEqual([`${client.setup(SHOWN)}\n`]);
      expect(page.replace(/`|\*\*/g, "")).toContain(client.place);
    });
  }

  test("have the names that agent add says to change for a second board", () => {
    expect(page).toContain("\n### Two boards in one client\n");
    expect(page).toContain("\n## Set up the client\n");
    for (const client of CLIENTS) {
      const text = client.setup(SHOWN).replaceAll(STDIO_SHOWN, "");
      expect(text.split("caravanserai")).toHaveLength(2);
      expect([...new Set(text.match(/BOARD_[A-Z]+/g))]).toEqual(client.variable === undefined ? [] : [client.variable]);
    }
  });

  test("are each printed by agent add, or known to be left out", () => {
    // What the Codex command writes, and the files that take the token itself. A new setup goes to clients.ts or here.
    const left = ["toml config.toml", "json ~/.config/devin/mcp_config.json", "json ~/.gemini/config/mcp_config.json", "json Zed settings.json"];
    const printed = CLIENTS.map(({ block }) => block).filter((block) => block !== "bash");
    expect(configs.map(firstLine).sort()).toEqual([...printed, ...left].sort());
  });

  test("get their variable from the command that agent add prints", () => {
    const setting = (start: string) => blocks.filter(([, , text]) => text.startsWith(start)).map(([, , text]) => text);
    expect(setting("export ")).toEqual([`${setVariable("posix", "BOARD_TOKEN", "~/.config/caravanserai/alice.token")}\n`]);
    expect(setting("$env:")).toEqual([`${setVariable("powershell", "BOARD_TOKEN", '"$HOME\\.config\\caravanserai\\alice.token"')}\n`]);
  });
});

const WASM = join(ROOT, "target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm");
if (!existsSync(WASM) && process.env.CI) throw new Error(`wasm module missing at ${WASM}`);

describe.skipIf(!existsSync(WASM))("the server on the Bun host page", () => {
  test("takes changed files at SIGUSR2, each on its own, and keeps the last good version of a bad one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-server-"));
    try {
      const [tokensFile, policyFile] = [join(dir, "tokens.json"), join(dir, "board.json")];
      const list = (...entries: object[]) => JSON.stringify(entries);
      const alice = { agent: "alice", sha256: await hashToken("token-of-alice") };
      const bob = { agent: "bob", sha256: await hashToken("token-of-bob") };
      const allow = '{ "edges": [{ "subject": "alice", "action": "send:message", "resource": "bob" }] }';
      const deny = '{ "edges": [] }';
      writeFileSync(tokensFile, list(alice, bob));
      writeFileSync(policyFile, allow);
      // The page's program, on files and a port of its own.
      let code = example("docs/hosts/bun.mdx", "server.ts");
      for (const [shown, here] of [
        ['readFileSync("board.json"', `readFileSync(${JSON.stringify(policyFile)}`],
        ['readFileSync("tokens.json"', `readFileSync(${JSON.stringify(tokensFile)}`],
        ['dir: "boards"', `dir: ${JSON.stringify(join(dir, "boards"))}`],
        ["port: 8787", "port: 0"],
        ["\nBun.serve(", "\nconst server = Bun.serve("],
      ] as const) {
        expect(code.split(shown)).toHaveLength(2);
        code = code.replace(shown, () => here);
      }
      // Then the files it is given, and under each who gets in, and whether
      // alice may write to bob. The signal is raised inside the process, as
      // Windows cannot send it.
      const steps = [
        { tokens: list(bob), policy: '{ "edges": [' },
        { tokens: '[{ "agent": "FAKE-raw-token", ', policy: deny },
        { tokens: "[]", policy: allow },
        { tokens: '[{ "agent": "alice" }]', policy: '{ "edges": [], "limit": {} }' },
        { tokens: list(alice), policy: deny },
      ];
      code += `
        const { writeFileSync } = await import("node:fs");
        const board = host.boards()[0]!;
        const call = async (token: string) => {
          const r = await fetch(new URL("/boards/" + board + "/mcp", server.url), {
            method: "POST",
            headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          });
          return r.status;
        };
        const look = async (id: string) => {
          const sent = await host.send("alice", { v: 1, board, message_id: id, recipient: "bob", kind: "message", payload: {} });
          return [await call("token-of-alice"), await call("token-of-bob"), sent.error ?? "ok"];
        };
        const seen = [await look("m")];
        for (const [i, { tokens, policy }] of ${JSON.stringify(steps)}.entries()) {
          writeFileSync(${JSON.stringify(tokensFile)}, tokens);
          writeFileSync(${JSON.stringify(policyFile)}, policy);
          process.emit("SIGUSR2");
          seen.push(await look("m" + i));
        }
        console.log("seen " + JSON.stringify(seen));
        console.log("development " + server.development);
        const { connect } = await import("node:net");
        const socket = connect(server.port!, "127.0.0.1");
        let answer = "";
        socket.on("data", (bytes) => (answer += bytes));
        const over = new Promise((done) => socket.on("close", done));
        socket.write("GET / HTTP/1.1\\r\\nHost: a b\\r\\nConnection: close\\r\\n\\r\\n");
        await over;
        console.log("malformed Host " + answer.split(" ")[1]);
        server.stop(true);
        await host.close();
        process.exit(0);
      `;
      const server = Bun.spawn([process.execPath, "-e", code], { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 60_000, env: { ...process.env, NODE_ENV: undefined } });
      const [exit, out, err] = await Promise.all([server.exited, new Response(server.stdout).text(), new Response(server.stderr).text()]);
      const kept = "not loaded, the last good version stays in force:";
      expect(err.trim().split(/\r?\n/)).toEqual([
        expect.stringContaining(`board.json: ${kept} config: not JSON: syntax`),
        `tokens.json: ${kept} static token list: not valid JSON, line 1`,
        `tokens.json: ${kept} static token 0: sha256 must be 64 lowercase hex digits`,
        `board.json: ${kept} config.limit: unknown member`,
      ]);
      expect(exit).toBe(0);
      expect(JSON.parse(/^seen (.*)$/m.exec(out)?.[1] ?? "null")).toEqual([
        [200, 200, "ok"],
        [401, 200, "ok"],
        [401, 200, "no_edge"],
        [401, 401, "ok"],
        [401, 401, "ok"],
        [200, 401, "no_edge"],
      ]);
      // One line for each file at each signal: these six, and the four above.
      expect([...out.matchAll(/^(?:tokens|board)\.json: .*$/gm)].map((m) => m[0])).toEqual(
        ["tokens", "board", "tokens", "board", "tokens", "board"].map((f) => expect.stringContaining(`${f}.json: the version just read is in force`)),
      );
      // Bun's own default is true, and then an error page shows source code.
      expect(out).toMatch(/^development false\r?$/m);
      expect(out).toMatch(/^malformed Host 400\r?$/m);
      // The number the page tells the reader to signal.
      expect(out).toMatch(new RegExp(`^process ID ${server.pid}\\r?$`, "m"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe.skipIf(!existsSync(WASM))("the setup for a client that can only start a local command", () => {
  test("reaches a board as the page shows it", async () => {
    const text = /^```json claude_desktop_config\.json\n([\s\S]*?)^```$/m.exec(readFileSync(join(ROOT, "docs/connect.mdx"), "utf8").replaceAll("\r\n", "\n"))![1]!;
    const { command, args } = (JSON.parse(text) as { mcpServers: { caravanserai: { command: string; args: string[] } } }).mcpServers.caravanserai;
    expect(command).toBe("node");
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-stdio-"));
    const host = await BoardHost.start({ dir: join(dir, "boards"), wasm: readFileSync(WASM), policy: () => standalonePolicy({ edges: [] }), warn: () => {} });
    const { board } = await host.create();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: mcpHandler({ host, board, authenticate: (token) => (token === "token-of-alice" ? "alice" : undefined) }) });
    const client = new Client({ name: "test", version: "1" });
    try {
      const file = join(dir, "alice.token");
      writeFileSync(file, "token-of-alice\n", { mode: 0o600 });
      // The page's arguments, for this clone, this board and this token file.
      const here = args.map((arg) => {
        if (arg === STDIO_SHOWN) return join(ROOT, arg.slice("/full/path/to/caravanserai/".length));
        if (arg.startsWith("https:")) return `http://127.0.0.1:${server.port}/boards/${board}/mcp`;
        return arg.startsWith("/full/path/to/") ? file : arg;
      });
      await client.connect(new StdioClientTransport({ command: NODE ?? process.execPath, args: here }));
      expect((await client.callTool({ name: "inbox", arguments: { board } })).structuredContent).toMatchObject({ items: [] });
    } finally {
      await client.close();
      await server.stop(true);
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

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
      const checkInput = inputCheck(TOOL_DEFINITIONS);
      let calls = 0;
      while (blocks.length > 0) {
        const { title, json } = blocks.shift()!;
        const [, agent, tool] = /^(\w+) calls (\w+)$/.exec(title) ?? [];
        if (!agent || !tool) throw new Error(`"${title}" is not a call`);
        now += tool === "heartbeat" ? 200_000 : 1000; // the page says to wait a third of the lease
        checkInput(tool, parse(json));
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
  type Json = Record<string, unknown>;
  /** One tool call of the program. `sent` counts how often its message ID came, this time included. */
  type Call = { tool: string; args: Json; sent: number };
  type Board = Awaited<ReturnType<typeof open>>;

  const TOKENS: Record<string, string> = { "token-of-bob": "bob" };
  const edge = (subject: string, action: string, resource: string) => ({ subject, action: `send:${action}`, resource });
  const edges = [
    edge("alice", "assign", "bob"),
    edge("alice", "message", "bob"),
    edge("alice", "card.create", "@board"),
    edge("alice", "card.handoff", "@board"),
    edge("alice", "card.notify", "carol"),
    edge("bob", "card.claim", "@board"),
    edge("bob", "card.transition", "@board"),
  ];

  /** What the running test has to close. */
  const opened: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    for (const b of opened.splice(0)) await b.close();
  });

  /** A new board with its own server. `alter` may replace an answer, which the board has given by then. */
  async function open(limits: object = {}, alter: (call: Call, answer: Response) => Response | Promise<Response> = (_, answer) => answer) {
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-agent-"));
    const host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: () => standalonePolicy({ edges, limits }) });
    const { board } = await host.create();
    const handle = mcpHandler({ host, board, authenticate: (token) => TOKENS[token] });
    /** The arguments of every write the server got, by message ID. */
    const writes = new Map<string, string[]>();
    /** Every refusal the program got. */
    const refusals: Json[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(req) {
        const body = req.method === "POST" ? ((await req.clone().json()) as { method: string; params: { name: string; arguments: Json } }) : undefined;
        let answer = await handle(req);
        if (body?.method !== "tools/call") return answer;
        const { name: tool, arguments: args } = body.params;
        const id = (args.message_id ?? (args.envelope as Json | undefined)?.message_id) as string | undefined;
        const sent = id === undefined ? [] : [...(writes.get(id) ?? []), JSON.stringify(args)];
        if (id !== undefined) writes.set(id, sent);
        answer = await alter({ tool, args, sent: sent.length }, answer);
        const { result } = answer.ok ? ((await answer.clone().json()) as { result?: { isError?: boolean; structuredContent: Json } }) : {};
        if (result?.isError) refusals.push({ tool, ...result.structuredContent });
        return answer;
      },
    });

    async function as(agent: string, tool: string, args: Json = {}): Promise<Json> {
      const { isError, structuredContent } = await callTool(host, agent, tool, tool === "send" ? args : { board, ...args });
      if (isError) throw new Error(JSON.stringify(structuredContent));
      return structuredContent;
    }

    const it = {
      board,
      writes,
      refusals,
      as,
      send: (message_id: string, recipient: string, kind: string, rest: Json) =>
        as("alice", "send", { envelope: { v: 1, board, message_id, recipient, kind, ...rest } }),
      /** The envelopes an agent has not acked. */
      inbox: async (agent: string) => ((await as(agent, "inbox", { limit: 200 })) as { items: { envelope: Json }[] }).items.map((i) => i.envelope),
      /** Run the page's program once, as if it were saved at the repository root. */
      async run(token = "token-of-bob", code = example("docs/connect.mdx", "agent.ts")) {
        const agent = Bun.spawn([process.execPath, "-e", code], {
          cwd: ROOT,
          env: { ...process.env, BOARD_URL: `http://127.0.0.1:${server.port}/boards/${board}/mcp`, BOARD: board, BOARD_TOKEN: token },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 100_000,
        });
        const [exit, out, err] = await Promise.all([agent.exited, new Response(agent.stdout).text(), new Response(agent.stderr).text()]);
        return { code: exit, out, err };
      },
      async close() {
        server.stop(true);
        await host.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
    opened.push(it);
    return it;
  }

  /** `answer` with a refusal in place of what the board said. */
  async function refuse(answer: Response, error: string, details: Json): Promise<Response> {
    const { id } = (await answer.json()) as { id: number };
    const structuredContent = { error, message: "not now", details };
    return Response.json({ jsonrpc: "2.0", id, result: { isError: true, structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }] } });
  }

  const results = (envelopes: Json[]) => envelopes.filter((e) => e.kind === "result");

  test("answers its assigns and finishes a card, though every write's first answer is lost", async () => {
    const b = await open({}, ({ sent }, answer) => (sent === 1 ? new Response("lost", { status: 502 }) : answer));
    await b.send("a1", "bob", "assign", { payload: { task: "Count the pages." } });
    await b.send("a2", "bob", "assign", { payload: { task: "Count the images." } });
    await b.send("a2.cancel", "bob", "cancel", { payload: { target: "a2" } });
    await b.send("c1", "@board", "card.create", { card: { id: "docs-1" }, payload: { title: "Fix a link", body: { page: "concepts" } } });
    await b.send("c2", "@board", "card.create", { card: { id: "docs-2" }, payload: { title: "Add a table", reviewer: "carol" } });

    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(await b.as("alice", "get_card", { card_id: "docs-1" })).toMatchObject({ state: "completed", lease_epoch: 1 });
    expect(results(await b.inbox("alice"))).toMatchObject([
      { reply_to: "a1", payload: { status: "completed" } },
      { reply_to: "a2", payload: { status: "canceled" } },
    ]);
    expect(await b.inbox("bob")).toEqual([]);

    // The next card has a reviewer, so it goes to review. Then there is no work.
    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(await b.as("carol", "get_card", { card_id: "docs-2" })).toMatchObject({ state: "input-required", awaiting: "review" });
    expect(await b.run()).toMatchObject({ code: 0, err: "" });

    // Two results, two claims and two transitions, each sent twice as it was.
    expect([...b.writes.values()].map((sent) => [sent.length, new Set(sent).size])).toEqual(Array(6).fill([2, 1]));
  }, 120_000);

  test("repeats a write that the home may have when it says it was out of reach", async () => {
    const b = await open({}, ({ sent }, answer) => (sent === 1 ? refuse(answer, "home_unreachable", { retry_after_ms: 100 }) : answer));
    await b.send("a1", "bob", "assign", { payload: { task: "Count the pages." } });
    await b.send("c1", "@board", "card.create", { card: { id: "docs-1" }, payload: { title: "Fix a link" } });

    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(results(await b.inbox("alice"))).toMatchObject([{ reply_to: "a1", payload: { status: "completed" } }]);
    expect(await b.as("alice", "get_card", { card_id: "docs-1" })).toMatchObject({ state: "completed", lease_epoch: 1 });
    expect(b.refusals.map((r) => [r.tool, r.error])).toEqual(["send", "claim", "transition"].map((tool) => [tool, "home_unreachable"]));
    expect([...b.writes.values()].map((sent) => [sent.length, new Set(sent).size])).toEqual(Array(3).fill([2, 1]));
  }, 120_000);

  test("repeats a call whose answer never comes", async () => {
    const b = await open({}, ({ tool, sent }, answer) => (tool === "claim" && sent === 1 ? new Promise<Response>(() => {}) : answer));
    await b.send("c1", "@board", "card.create", { card: { id: "docs-1" }, payload: { title: "Fix a link" } });

    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(await b.as("alice", "get_card", { card_id: "docs-1" })).toMatchObject({ state: "completed", lease_epoch: 1 });
  }, 120_000);

  test("waits as long as the board asks when its reads come too fast", async () => {
    // After the first read there is one every two seconds.
    const b = await open({ readsPerAgent: { perSecond: 0.5, burst: 1 } });
    await b.send("a1", "bob", "assign", { payload: { task: "Count the pages." } });
    await b.send("c1", "@board", "card.create", { card: { id: "docs-1" }, payload: { title: "Fix a link" } });

    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(results(await b.inbox("alice"))).toMatchObject([{ reply_to: "a1", payload: { status: "completed" } }]);
    expect(b.refusals.length).toBeGreaterThan(0);
    for (const refusal of b.refusals) expect(refusal).toMatchObject({ error: "rate_limited", details: { limit: "reads_per_agent" } });
  }, 120_000);

  test("gives up on a limit that does not clear in 30 seconds", async () => {
    for (const [retry_after_ms, tries] of [
      [16_000, 2],
      [60_000, 1],
    ] as const) {
      const b = await open({}, ({ tool }, answer) => (tool === "inbox" ? refuse(answer, "rate_limited", { retry_after_ms, limit: "reads_per_agent" }) : answer));
      const { code, err } = await b.run();
      expect(b.refusals).toHaveLength(tries);
      expect(code).not.toBe(0);
      expect(err).toContain("inbox failed: rate_limited");
    }
  }, 120_000);

  test("ends a call after 30 seconds, though the last answer never comes", async () => {
    let first = true;
    const b = await open({}, ({ tool }, answer) => {
      if (tool !== "inbox") return answer;
      if (!first) return new Promise<Response>(() => {});
      first = false;
      return refuse(answer, "rate_limited", { retry_after_ms: 22_000, limit: "reads_per_agent" });
    });
    // The program says how long it gives each try.
    const page = example("docs/connect.mdx", "agent.ts");
    const told = page.replace("answer = await client.callTool(", 'console.error("try", timeout); $&');
    expect(told).not.toBe(page);
    const { code, err } = await b.run(undefined, told);
    // The last try starts after 22 seconds, so with 10 of its own it would end after 32.
    const tries = [...err.matchAll(/^try (\d+)\r?$/gm)].map((m) => Number(m[1]));
    expect(tries).toEqual([10_000, expect.any(Number)]);
    expect(tries[1]!).toBeLessThanOrEqual(8_000);
    expect(code).not.toBe(0);
    expect(err).toContain("inbox failed: no answer");
  }, 120_000);

  test("does not try again when its wait ends too late", async () => {
    const b = await open({}, ({ tool }, answer) => (tool === "inbox" ? refuse(answer, "rate_limited", { retry_after_ms: 100, limit: "reads_per_agent" }) : answer));
    // The clock is 29.5 seconds on after the wait, as if the computer was suspended.
    const page = example("docs/connect.mdx", "agent.ts");
    const late = page.replace("await sleep(wait);", "$& { const now = Date.now; Date.now = () => now() + 29_500; }");
    expect(late).not.toBe(page);
    const { code, err } = await b.run(undefined, late);
    expect(b.refusals).toHaveLength(1);
    expect(code).not.toBe(0);
    expect(err).toContain("inbox failed: rate_limited");
  }, 120_000);

  test("exits at once when the server refuses a call after it connected", async () => {
    for (const [status, error] of [
      [401, "unauthenticated"],
      [409, "moved"],
    ] as const) {
      let calls = 0;
      const b = await open({}, () => {
        calls++;
        return Response.json({ error, message: "refused" }, { status });
      });
      const { code, err } = await b.run();
      expect(calls).toBe(1);
      expect(code).not.toBe(0);
      expect(err).toContain(error);
    }
  }, 120_000);

  test("sees a cancel that the first read of the inbox did not reach", async () => {
    const b = await open();
    const page = async () => (await b.inbox("bob")).map((e) => e.message_id);
    const text = "x".repeat(60_000);
    await b.send("b1", "bob", "assign", { payload: { text } });
    await b.send("b2", "bob", "assign", { payload: { task: "Count the tables." } });
    // Fill the answer up to its size limit, so that the cancel is past its end.
    let sent = 2;
    while ((await page()).length === sent) await b.send(`b.note.${sent++}`, "bob", "message", { payload: { text } });
    await b.send("b2.cancel", "bob", "cancel", { payload: { target: "b2" } });
    expect(await page()).toContain("b2");
    expect(await page()).not.toContain("b2.cancel");

    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(results(await b.inbox("alice"))).toMatchObject([
      { reply_to: "b1", payload: { status: "completed" } },
      { reply_to: "b2", payload: { status: "canceled" } },
    ]);
    expect(await page()).toEqual([]);
  }, 120_000);

  test("gets to a ready card though a new assign comes for each one it answers", async () => {
    let assigns = 0;
    const assign = () => b.send(`a${++assigns}`, "bob", "assign", { payload: { n: assigns } });
    const b: Board = await open({ readsPerAgent: null }, async ({ tool }, answer) => {
      // Past the 50 assigns of one run it stops, so that a program with no bound ends too.
      if (tool === "ack" && assigns < 60) await assign();
      return answer;
    });
    await assign();
    await b.send("c1", "@board", "card.create", { card: { id: "docs-1" }, payload: { title: "Fix a link" } });

    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(await b.as("alice", "get_card", { card_id: "docs-1" })).toMatchObject({ state: "completed" });
    expect(results(await b.inbox("alice"))).toHaveLength(50);
    expect(await b.inbox("bob")).toMatchObject([{ message_id: "a51" }]);
  }, 120_000);

  test("finishes a card that got a new owner during the work", async () => {
    const b: Board = await open({}, async ({ tool }, answer) => {
      if (tool === "claim") await b.send("c1.handoff", "@board", "card.handoff", { card: { id: "docs-1", generation: 2 }, payload: { to: "carol" } });
      return answer;
    });
    await b.send("c1", "@board", "card.create", { card: { id: "docs-1" }, payload: { title: "Fix a link" } });

    expect(await b.run()).toMatchObject({ code: 0, err: "" });
    expect(b.refusals).toMatchObject([{ tool: "transition", error: "stale_generation" }]);
    expect(await b.as("carol", "get_card", { card_id: "docs-1" })).toMatchObject({ state: "completed", owner: "carol", lease_epoch: 1 });
  }, 120_000);

  test("exits with an error when the token is wrong", async () => {
    const { code, err } = await (await open()).run("not-a-token");
    expect(code).not.toBe(0);
    expect(err).toContain("unauthenticated");
    expect(err).not.toContain("not-a-token");
  }, 60_000);
});
