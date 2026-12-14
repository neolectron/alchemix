import * as fs from "node:fs";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { terminal } from "./features/terminal.ts";
import * as Nix from "./src/index.ts";

const ssh = { host: "127.0.0.1", identityFile: ".alchemix/ssh/id_ed25519" };
/** Host keys vm/up.sh recorded for the test VMs. */
const hostKey = (machine: string) => fs.readFileSync(`.alchemix/vms/${machine}.hostkey`, "utf8");
const signingKey = ".alchemix/nix/signing.sec";

export default Alchemy.Stack(
  "Alchemix",
  {
    providers: Layer.mergeAll(Nix.providers(), Alchemy.RandomProvider()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const server = yield* Nix.Machine("server", {
      configuration: "vm/server.nix",
      system: "x86_64-linux",
      ssh: { ...ssh, port: 2201, hostKey: hostKey("server") },
      address: "192.168.77.10",
      signingKey,
      // A module written in TypeScript: its body is checked against NixOS's
      // options, and `config` reads are typed (a string here).
      imports: [
        Nix.module.nixos({ formals: ["config"], ellipsis: true }, ({ config }) => ({
          environment: { etc: { "alchemix-typed": { text: Nix.nix`${config.networking.hostName} from a typed module` } } },
        })),
      ],
    });
    const laptop = yield* Nix.Machine("laptop", {
      configuration: "vm/laptop.nix",
      system: "x86_64-linux",
      ssh: { ...ssh, port: 2202, hostKey: hostKey("laptop") },
      signingKey,
    });

    const apiKey = yield* Alchemy.makeRandom("proxy-api-key", { bytes: 24 });
    const port = yield* Config.Int("PROXY_PORT").pipe(Config.withDefault(8317));
    const withClaude = yield* Config.Boolean("WITH_CLAUDE").pipe(Config.withDefault(true));

    const proxy = yield* Nix.CLIProxyAPI("cliproxy", { compute: server, apiKey, port });
    // Alice's own home-manager config on the laptop, deployed as alice.
    // Her shell setup, written in TypeScript (no .nix file): typed options,
    // nixpkgs packages by name, and a package from a locked flake.
    const withTerminal = yield* Config.Boolean("WITH_TERMINAL").pipe(Config.withDefault(true));
    const alice = yield* Nix.Home("alice", {
      on: laptop,
      user: "alice",
      config: withTerminal ? terminal("/home/alice") : undefined,
      packages: withTerminal ? ["jq", "ripgrep"] : undefined,
      imports: [
        Nix.module.homeManager({ formals: ["config"], ellipsis: true }, ({ config }) => ({
          xdg: { configFile: { "alchemix-typed": { text: Nix.nix`home ${config.home.homeDirectory}, typed` } } },
        })),
      ],
    });
    if (withClaude) {
      yield* Nix.ClaudeCode("claude", { home: alice, inference: proxy.inference });
    }

    return {
      inference: proxy.inference.url,
      server: server.toplevel,
      laptop: laptop.toplevel,
      alice: alice.generation,
    };
  }),
);
