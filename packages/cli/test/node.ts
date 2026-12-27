// The Node of this machine, for the tests that run a program with it.

const path = Bun.which("node") ?? undefined;
const [major = 0, minor = 0] = path === undefined ? [] : Bun.spawnSync([path, "--version"]).stdout.toString().slice(1).split(".").map(Number);

/** Node, when there is one here that runs TypeScript source without a flag: 22.18, 23.6 or newer. */
export const NODE = major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18) ? path : undefined;

/** Whether that Node has agents that take a proxy from the environment: 22.21, 24.5 or newer. */
export const NODE_PROXIES = major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);

/** What a program itself wrote to stderr: Node 23.6 to 24.2 first warns there that it runs TypeScript source. */
export const withoutNodeWarning = (err: string): string => err.replace(/^\(node:\d+\) ExperimentalWarning: Type Stripping .*\r?\n\(Use .*\r?\n/m, "");
