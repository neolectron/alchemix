// Deliberate mistakes. `tsc -p test/types` must report each one; see
// test/types.test.ts for the exact expected errors.
import claudeCode from "../../modules/home/claude-code.nix";
import cliproxyapi from "../../modules/nixos/cliproxyapi.nix";
import type { Home } from "../../src/Home.ts";
import type { Machine } from "../../src/Machine.ts";
import { nixModule } from "../../src/modules.ts";

// port is `types.port` in the module: a string is rejected.
nixModule(cliproxyapi, { alchemix: { cliproxy: { port: "8317", apiKeyFile: "/k" } } });

// apiKeyFile has no default in the module: leaving it out is rejected.
nixModule(cliproxyapi, { alchemix: { cliproxy: { port: 8317 } } });

// A misspelled option is rejected.
nixModule(cliproxyapi, { alchemix: { cliproxy: { prot: 8317, apiKeyFile: "/k" } } });

declare const machine: Machine;
declare const home: Home;
const hm = nixModule(claudeCode, { alchemix: { claudeCode: { baseUrl: "http://x", apiKeyFile: "/k" } } });
const os = nixModule(cliproxyapi, { alchemix: { cliproxy: { apiKeyFile: "/k" } } });

// A home-manager module (`_class = "homeManager"`) cannot go on a machine...
machine.bind("claude", hm);

// ...nor a NixOS module (`_class = "nixos"`) into a home.
home.bind("proxy", os);

// The right pairings are fine.
machine.bind("proxy", os);
home.bind("claude", hm);
