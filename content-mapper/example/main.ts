import cliproxy from "./cliproxy.nix";
import { nixService } from "./alchemix.ts";

// Typed from `options.services.cliproxy` in cliproxy.nix.
export const proxy = nixService(cliproxy, {
  services: {
    cliproxy: {
      enable: true,
      port: 8317,
      logLevel: "debug",
      apiKeys: ["sk-local"],
    },
  },
});

const port: number | undefined = proxy.options.services.cliproxy.port;
export { port };
