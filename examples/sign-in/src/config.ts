// The deployment's own settings, read once from wrangler.jsonc `vars`. A
// mistake in the address or the lists throws here, so the Worker does not start
// with half of them.

import { ConfigError, parseConfig, type StandaloneConfig } from "@caravanserai/standalone";

/** The sign-in a token stands for: who, as which agent, since when. Kept in the grant, set by this Worker only. */
export interface SignIn {
  github_id: number;
  agent: string;
  /** Milliseconds since 1970. */
  signed_in_at: number;
}

/** One person: a GitHub account by its number, which never changes, and the agents they may be. */
export interface Person {
  github_id: number;
  agents: string[];
  /** Sign-ins before this time, in milliseconds since 1970, no longer count. */
  signed_in_after?: number;
}

const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const NAME = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;

function object(at: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(at, "must be an object");
  return value as Record<string, unknown>;
}

/** Where the Worker is served: the only address it answers at, so it must be exactly as browsers write it. */
export function parseOrigin(value: unknown): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
  const safe = url?.protocol === "https:" || (url?.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
  if (!url || !safe || url.origin !== value) throw new ConfigError("ORIGIN", "must be like https://boards.example.com, in lower case, with no path and no slash at the end");
  return url.origin;
}

/** The people who may sign in. `[]` admits nobody. */
export function parsePeople(value: unknown): Person[] {
  if (!Array.isArray(value)) throw new ConfigError("PEOPLE", "must be a list");
  const ids = new Set<number>();
  const agents = new Set<string>();
  return value.map((entry, i) => {
    const at = `PEOPLE[${i}]`;
    const person = object(at, entry);
    for (const key of Object.keys(person)) {
      if (!["github_id", "agents", "signed_in_after"].includes(key)) throw new ConfigError(`${at}.${key}`, "is not a known member");
    }
    const id = person.github_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new ConfigError(`${at}.github_id`, "must be the account's number, not its name");
    if (ids.has(id)) throw new ConfigError(`${at}.github_id`, "is in the list twice");
    ids.add(id);
    if (!Array.isArray(person.agents) || person.agents.length === 0) throw new ConfigError(`${at}.agents`, "must name at least one agent");
    person.agents.forEach((agent, j) => {
      if (typeof agent !== "string" || !AGENT_ID.test(agent)) throw new ConfigError(`${at}.agents[${j}]`, "must be an agent ID");
      // One agent is one person's: a receipt names the agent only.
      if (agents.has(agent)) throw new ConfigError(`${at}.agents[${j}]`, "is in the list twice");
      agents.add(agent);
    });
    const after = person.signed_in_after;
    if (after !== undefined && (typeof after !== "number" || !Number.isInteger(after) || after < 1_000_000_000_000 || after > 253_402_300_799_999)) {
      throw new ConfigError(`${at}.signed_in_after`, "must be a time in milliseconds since 1970");
    }
    return { github_id: id, agents: person.agents as string[], ...(after !== undefined && { signed_in_after: after }) };
  });
}

/** Whether a sign-in still counts: the person is listed, the agent is still theirs, and it is recent enough. */
export function counts(people: readonly Person[], signIn: SignIn): boolean {
  const person = people.find((p) => p.github_id === signIn.github_id);
  return person !== undefined && person.agents.includes(signIn.agent) && signIn.signed_in_at >= (person.signed_in_after ?? 0);
}

/** The boards, by board ID, each with the name people see. */
export function parseBoards(value: unknown): Map<string, string> {
  const boards = new Map<string, string>();
  for (const [name, id] of Object.entries(object("BOARDS", value))) {
    if (!NAME.test(name)) throw new ConfigError(`BOARDS.${name}`, "must be a letter, then up to 31 letters, digits or hyphens");
    if (typeof id !== "string" || !ULID.test(id)) throw new ConfigError(`BOARDS.${name}`, "must be a board ID (a ULID)");
    if (boards.has(id)) throw new ConfigError(`BOARDS.${name}`, "names a board that another name has");
    boards.set(id, name);
  }
  if (boards.size === 0) throw new ConfigError("BOARDS", "must name at least one board");
  return boards;
}

/** Who may do what to whom. Anything no row allows is refused. */
export const parseEdges = (value: unknown): StandaloneConfig => parseConfig({ edges: value });
