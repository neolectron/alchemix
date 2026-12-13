// Fixture for test/completion.test.ts: the test asks the TypeScript language
// server for completions at the marked spots, as an editor would.
import { pkgs } from "../../src/nix.ts";
import type { HomeConfig } from "../../generated/home.ts";

export const pkg = pkgs.eza; // completion after `pkgs.`
export const config: HomeConfig = { programs: { tmux: {} } }; // completion inside `tmux: {}`
export const keyMode: HomeConfig = { programs: { tmux: { keyMode: "vi" } } }; // completion inside `"vi"`
