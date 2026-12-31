// The guide's program for a board behind Cloudflare Access, as the page shows
// it, in local workerd. Access is not here: the test signs JWTs as it would,
// and serves their key. Needs the release wasm build and Node.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, startWrangler, WASM } from "../../../packages/worker/test/wrangler";
import { stop, whoami as call } from "./local";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

setDefaultTimeout(60_000);

const page = readFileSync(new URL("../../../docs/sign-in.mdx", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const program = /^```ts access\.ts\n([\s\S]*?)^```$/m.exec(page)![1]!;
/** A value the program names. */
const shown = (name: string) => new RegExp(`^const ${name} = "([^"]+)"`, "m").exec(program)![1]!;
const people = [...program.matchAll(/^  \["([^"]+)", "([^"]+)"\],$/gm)].map(([, id, agent]) => ({ id: id!, agent: agent! }));

const access = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** What Access sends about a person, with `claims` in place of the usual ones. */
function assertion(claims: Record<string, unknown> = {}, key: KeyObject = access.privateKey): string {
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "RS256", kid: "test", typ: "JWT" })}.${part({ iss: shown("TEAM"), aud: [shown("AUDIENCE")], sub: people[0]!.id, type: "app", iat: now, nbf: now, exp: now + 600, ...claims })}`;
  return `${body}.${sign("sha256", Buffer.from(body), key).toString("base64url")}`;
}

describe.skipIf(!present)("the guide's board behind Cloudflare Access", () => {
  let wrangler: Awaited<ReturnType<typeof startWrangler>>;
  let folder: string;
  let origin: string;

  beforeAll(async () => {
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    folder = mkdtempSync(join(tmpdir(), "caravanserai-access-"));
    writeFileSync(join(folder, "access.ts"), program.replace("./target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", fileURLToPath(WASM).replaceAll("\\", "/")));
    const certs = `${shown("TEAM")}/cdn-cgi/access/certs`;
    const keys = { keys: [{ ...access.publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }] };
    writeFileSync(
      join(folder, "entry.ts"),
      `import program, { Board } from "./access";
globalThis.fetch = (async (input) => {
  const { url } = new Request(input);
  if (url !== ${JSON.stringify(certs)}) throw new Error("asked for " + url);
  return Response.json(${JSON.stringify(keys)});
});
export { Board };
export default program;
`,
    );
    const source = (name: string) => fileURLToPath(new URL(`../../../packages/${name}/src/index.ts`, import.meta.url));
    writeFileSync(
      join(folder, "wrangler.json"),
      JSON.stringify({
        name: "access",
        main: "entry.ts",
        compatibility_date: "2026-12-01",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: { bindings: [{ name: "BOARDS", class_name: "Board" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Board"] }],
        // The program stands outside the repository here.
        alias: { "@caravanserai/worker": source("worker"), "@caravanserai/standalone": source("standalone") },
      }),
    );
    wrangler = await startWrangler(port, { cwd: folder, config: "wrangler.json", args: ["--persist-to", "state"] });
  }, 150_000);

  afterAll(() => stop(wrangler?.child, folder), 60_000);

  const whoami = (headers: Record<string, string>) => call(origin, shown("BOARD"), headers);

  test("the first person to come makes the board, and each on the list is their agent", async () => {
    const both = people.map(({ id }) => whoami({ "cf-access-jwt-assertion": assertion({ sub: id }) }));
    expect(await Promise.all(both)).toEqual(people.map(({ agent }) => [200, agent]));
  });

  test("the app's own token does not count, and does not stand in the way", async () => {
    const good = assertion();
    expect(await whoami({ authorization: "Bearer oauth:something-of-access", "cf-access-jwt-assertion": good })).toEqual([200, people[0]!.agent]);
    expect(await whoami({ authorization: `Bearer ${good}` })).toEqual([401]);
  });

  test("nobody else gets in", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await whoami({})).toEqual([401]);
    for (const bad of [
      assertion({}, stranger.privateKey), // not signed by Access
      assertion({ aud: ["f".repeat(64)] }), // for another application
      assertion({ iss: "https://other.cloudflareaccess.com" }), // of another team
      assertion({ sub: "11111111-2222-3333-4444-555555555555" }), // not on the list
      assertion({ sub: "" }), // a service token
      assertion({ iat: now - 900, nbf: now - 900, exp: now - 300 }), // over
    ]) {
      expect(await whoami({ "cf-access-jwt-assertion": bad })).toEqual([401]);
    }
  });
});
