/**
 * A whole setup as one Alchemy stack: a NixOS workstation, a Mac, homes on
 * both, an AI proxy on the workstation. Type-checked (test/types.test.ts);
 * the workstation part is evaluated by test/scratch.test.ts.
 */
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Nix from "../src/index.ts";
import { desktop, hardware, shell } from "./workstation.ts";

const { module } = Nix;
const signingKey = ".alchemix/nix/signing.sec";

/** Git everywhere, the same way. */
const git = module.home(() => ({
  programs: { git: { enable: true, settings: { user: { name: "Manu", email: "manu@example.com" } } } },
}));

/** macOS defaults, typed from nix-darwin. */
const macDefaults = module.darwin(() => ({
  system: {
    defaults: { dock: { autohide: true }, NSGlobalDomain: { AppleShowAllExtensions: true } },
    primaryUser: "manu",
    stateVersion: 6,
  },
}));

export default Alchemy.Stack(
  "Home",
  { providers: Layer.mergeAll(Nix.providers(), Alchemy.RandomProvider()), state: Alchemy.localState() },
  Effect.gen(function* () {
    const workstation = yield* Nix.NixOS("workstation", {
      ssh: { host: "workstation.lan", hostKey: "ssh-ed25519 AAAA…" },
      signingKey,
      imports: [hardware, desktop],
      config: {
        networking: { hostName: "workstation" },
        users: { users: { manu: { isNormalUser: true, extraGroups: ["wheel"] } } },
        system: { stateVersion: "26.11" },
      },
      homes: { manu: [shell, git] },
    });

    const mac = yield* Nix.Darwin("macbook", { imports: [macDefaults], packages: ["jq"] });
    yield* Nix.Home("manu-on-mac", { on: mac, user: "manu", imports: [git] });

    const apiKey = yield* Alchemy.makeRandom("proxy-key", { bytes: 24 });
    const proxy = yield* Nix.CLIProxyAPI("ai", { compute: workstation, apiKey, port: 8317 });

    return { workstation: workstation.toplevel, ai: proxy.inference.url };
  }),
);
