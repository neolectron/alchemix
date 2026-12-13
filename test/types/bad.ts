// Deliberate mistakes. `tsc -p test/types` must report each one; see
// test/types.test.ts for the exact expected errors.
import cliproxyapi from "../../modules/cliproxyapi.nix";
import { nixModule } from "../../src/Machine.ts";

// port is `types.port` in the module: a string is rejected.
nixModule(cliproxyapi, { alchemix: { cliproxy: { port: "8317", apiKeyFile: "/k" } } });

// apiKeyFile has no default in the module: leaving it out is rejected.
nixModule(cliproxyapi, { alchemix: { cliproxy: { port: 8317 } } });

// A misspelled option is rejected.
nixModule(cliproxyapi, { alchemix: { cliproxy: { prot: 8317, apiKeyFile: "/k" } } });
