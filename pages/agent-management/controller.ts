import { signal } from "nsh";
import * as api from "../../lib/api";
import { abbreviateHome } from "./model";

export type AgentManagementController = ReturnType<typeof createAgentManagementController>;

/**
 * The page asks the platform for the home directory once, so a card can write
 * the paths under it with `~` instead of the account name.
 */
export function createAgentManagementController() {
  const home = signal<string | null>(null);

  void api
    .homeDirectory()
    .then((directory) => home.set(directory))
    .catch(() => home.set(null));

  return {
    /** A directory as its card shows it: the user's home written as `~`. */
    pathLabel: (path: string) => abbreviateHome(path, home()),
  };
}
