// The setups of docs/connect.mdx that can be pasted as they are, for `agent
// add --client`. A test compares each with the page, so a change here goes
// there too. The clients that keep the token in their own file are not here:
// the page has their steps.

import { join } from "node:path";
import { quote } from "./output";

/** What goes into a setup. */
export interface Connection {
  /** The board's MCP URL. */
  url: string;
  /** Full path of the file with the token. */
  tokenFile: string;
  /** Full path of caravanserai-stdio. */
  stdio: string;
}

export interface Client {
  /** For --client. */
  name: string;
  /** For the message. */
  title: string;
  /** The variable the setup reads the token from. Absent when it reads the file. */
  variable?: "BOARD_TOKEN" | "BOARD_AUTH";
  /** What to do with the text: the words of the page, without its marks. */
  place: string;
  /** The first line of its block on the page, after the three backticks. */
  block: string;
  /** The text to paste, with no line break at its end. */
  setup(to: Connection): string;
}

/** caravanserai-stdio in a clone. Once this command is packed for npm, a setup has to name the installed command in its place. */
export const STDIO = join(import.meta.dir, "stdio", "main.ts");

/** `path` with the slashes that a config needs no escapes for. Windows takes them too. */
const slashed = (path: string): string => (process.platform === "win32" ? path.replaceAll("\\", "/") : path);

/** A string of JSON, and also of TOML and of YAML. */
const string = (value: string): string => JSON.stringify(value);

/** In the order of the help. */
export const CLIENTS: readonly Client[] = [
  {
    name: "claude-code",
    title: "Claude Code",
    variable: "BOARD_TOKEN",
    place: "Save as .mcp.json in the project, then start claude there and approve the server",
    block: "json .mcp.json",
    setup: ({ url }) => `{
  "mcpServers": {
    "caravanserai": {
      "type": "http",
      "url": ${string(url)},
      "headers": { "Authorization": "Bearer \${BOARD_TOKEN}" }
    }
  }
}`,
  },
  {
    name: "codex",
    title: "Codex",
    variable: "BOARD_TOKEN",
    place: "Run this",
    block: "bash",
    // On one line: PowerShell does not take the page's `\` at the end of one.
    setup: ({ url }) => `codex mcp add caravanserai --url ${quote(url)} --bearer-token-env-var BOARD_TOKEN`,
  },
  {
    name: "copilot",
    title: "VS Code and Copilot CLI",
    variable: "BOARD_TOKEN",
    place: "save as ~/.copilot/mcp-config.json, or as .mcp.json at the workspace root",
    block: "json ~/.copilot/mcp-config.json",
    setup: ({ url }) => `{
  "mcpServers": {
    "caravanserai": {
      "type": "http",
      "url": ${string(url)},
      "headers": { "Authorization": "Bearer \${BOARD_TOKEN}" },
      "tools": ["*"]
    }
  }
}`,
  },
  {
    name: "gemini-cli",
    title: "Gemini CLI",
    variable: "BOARD_TOKEN",
    place: "Add to ~/.gemini/settings.json, or to .gemini/settings.json in the project",
    block: "json settings.json",
    setup: ({ url }) => `{
  "mcpServers": {
    "caravanserai": {
      "httpUrl": ${string(url)},
      "headers": { "Authorization": "Bearer \${BOARD_TOKEN}" }
    }
  }
}`,
  },
  {
    name: "grok-build",
    title: "Grok Build (Cursor)",
    // The page says why it is not BOARD_TOKEN.
    variable: "BOARD_AUTH",
    place: "Save as .cursor/mcp.json in the project, or ~/.cursor/mcp.json for every project, then restart the app",
    block: "json .cursor/mcp.json",
    setup: ({ url }) => `{
  "mcpServers": {
    "caravanserai": {
      "url": ${string(url)},
      "headers": { "Authorization": "Bearer \${env:BOARD_AUTH}" }
    }
  }
}`,
  },
  {
    name: "grok-cli",
    title: "Grok CLI",
    variable: "BOARD_TOKEN",
    place: "Add to ~/.grok/config.toml",
    block: "toml ~/.grok/config.toml",
    setup: ({ url }) => `[mcp_servers.caravanserai]
url = ${string(url)}
headers = { "Authorization" = "Bearer \${BOARD_TOKEN}" }`,
  },
  {
    name: "opencode",
    title: "OpenCode",
    variable: "BOARD_TOKEN",
    place: "This is the format of OpenCode 2. Save as opencode.json in the project, or as ~/.config/opencode/opencode.json for every project",
    block: "json opencode.json",
    setup: ({ url }) => `{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "caravanserai": {
        "type": "remote",
        "url": ${string(url)},
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:BOARD_TOKEN}" }
      }
    }
  }
}`,
  },
  {
    name: "hermes",
    title: "Hermes",
    variable: "BOARD_TOKEN",
    place: "Add to ~/.hermes/config.yaml, or on Windows to %LOCALAPPDATA%\\hermes\\config.yaml",
    block: "yaml config.yaml",
    setup: ({ url }) => `mcp_servers:
  caravanserai:
    url: ${string(url)}
    headers:
      Authorization: "Bearer \${BOARD_TOKEN}"`,
  },
  {
    name: "claude-desktop",
    title: "Claude Desktop",
    place: "open Settings > Developer > Edit Config, add this, then quit the app and start it again",
    block: "json claude_desktop_config.json",
    setup: ({ url, tokenFile, stdio }) => `{
  "mcpServers": {
    "caravanserai": {
      "command": "node",
      "args": [
        ${string(slashed(stdio))},
        ${string(url)},
        "--token-file",
        ${string(slashed(tokenFile))}
      ]
    }
  }
}`,
  },
];

/** The command that puts the token in `variable`. `file` is one word of that shell, already quoted. */
export function setVariable(shell: "posix" | "powershell", variable: string, file: string): string {
  // Without -LiteralPath, a `[` in the path starts a pattern.
  return shell === "posix" ? `export ${variable}="$(cat ${file})"` : `$env:${variable} = (Get-Content -LiteralPath ${file} -Raw).Trim()`;
}
