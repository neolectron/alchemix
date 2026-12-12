import cliproxy from "./cliproxy.nix";
import { nixService } from "./alchemix.ts";

// Deliberate errors: port is `types.port` (number), logLevel is an enum, apiKeys is required.
export const broken = nixService(cliproxy, {
  services: {
    cliproxy: {
      port: "8317",
      logLevel: "verbose",
    },
  },
});

// Deliberate error: `apiKeys` has no default in the module, so it is required.
export const missing = nixService(cliproxy, { services: { cliproxy: { enable: true } } });
