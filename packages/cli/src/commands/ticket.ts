// caravanserai ticket: print the ticket of every board of a setup, from the
// home record in its store. It takes no lock, so it works while the server
// runs, and it signs nothing.

import { ticketOf } from "../address";
import type { Command } from "../args";
import { readPlaces } from "../boards";
import { CliError, commandLine, result, say } from "../output";
import { requireSetup, setupPaths } from "../setup";

export const ticket: Command = {
  name: "ticket",
  takes: "[dir]",
  most: 1,
  summary: "Print the ticket of each board in the directory",
  about: `Prints one ticket on each line, also while the server runs. "dir" is the
current directory by default. The ticket of a board that has moved names its
new home. A board with no public address has no ticket: the exit code is then 1.`,
  options: {},
  async run({ positionals }) {
    const paths = setupPaths(positionals[0] ?? ".");
    requireSetup(paths);
    const { places, failed } = readPlaces(paths.boards);
    const missing = [...failed].map(([board, why]) => `the store of board ${board} cannot be read: ${why}`);
    for (const { board, record, movedTo } of places) {
      if (record) {
        result(ticketOf(record));
        if (movedTo !== undefined) say(`board ${board} has moved: its ticket names the new home, ${movedTo}`);
      } else {
        missing.push(
          `board ${board} has signed no home record, so it has no ticket. If server.json has a url, start the server once. If not, run: ${commandLine("init", [paths.root], { url: "https://<host>" })}`,
        );
      }
    }
    if (places.length + failed.size === 0) missing.push(`there is no board in ${paths.boards}`);
    if (missing.length > 0) throw new CliError(missing);
  },
};
