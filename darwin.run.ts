/**
 * The same services as alchemy.run.ts, all on the Mac Alchemy runs on:
 * nix-darwin for the system, home-manager for the current user, no SSH.
 *
 *   NODE_OPTIONS='--import ./src/register.mjs' alchemy deploy --config darwin.run.ts
 */
import * as os from "node:os";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Nix from "./src/index.ts";

export default Alchemy.Stack(
  "AlchemixDarwin",
  {
    providers: Layer.mergeAll(Nix.providers(), Alchemy.RandomProvider()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    // No `ssh`: this Mac. Activation goes through `sudo -n`.
    const mac = yield* Nix.Machine("mac", { configuration: "darwin/mac.nix" });

    const apiKey = yield* Alchemy.makeRandom("proxy-api-key", { bytes: 24 });
    const port = yield* Config.Int("PROXY_PORT").pipe(Config.withDefault(8317));
    const withClaude = yield* Config.Boolean("WITH_CLAUDE").pipe(Config.withDefault(true));

    // A launchd daemon here, a systemd service on NixOS: same resource.
    const proxy = yield* Nix.CLIProxyAPI("cliproxy", { compute: mac, apiKey, port });
    // The current user's home-manager home, deployed as that user.
    const me = yield* Nix.Home("me", { on: mac, user: os.userInfo().username });
    if (withClaude) {
      yield* Nix.ClaudeCode("claude", { home: me, inference: proxy.inference });
    }

    return { inference: proxy.inference.url, mac: mac.toplevel, me: me.generation };
  }),
);
