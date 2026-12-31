import { expect, test } from "bun:test";
import { parse } from "yaml";

test("the project page cites both canonical JSON implementations", async () => {
  const root = new URL("../", import.meta.url);
  const hub = await Bun.file(new URL("hub.json", root)).json();
  const path = ".github/workflows/canonical-json.yml";
  const workflow = parse(await Bun.file(new URL(path, root)).text()) as {
    jobs: Record<string, { steps: { run?: string }[] }>;
  };
  expect(hub.claim.source).toBe("https://github.com/The-40-Thieves/caravanserai/blob/main/" + path);
  expect(hub.claim.text).toContain("two languages, Rust and TypeScript");
  expect(workflow.jobs.rust?.steps.some(step => step.run === "cargo test --locked")).toBe(true);
  expect(workflow.jobs.typescript?.steps.some(step => step.run === "bun run test")).toBe(true);
  expect(hub.docs_url).toBe("https://docs.the40thieves.dev/caravanserai");
});
