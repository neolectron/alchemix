import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import cliproxyDarwin from "../modules/darwin/cliproxyapi.nix";
import claudeCode from "../modules/home/claude-code.nix";
import cliproxyNixos from "../modules/nixos/cliproxyapi.nix";
import type { Home } from "./Home.ts";
import type { Machine } from "./Machine.ts";
import { nixModule } from "./modules.ts";
import { isDarwin, localSystem } from "./target.ts";

type Secret = Redacted.Redacted<string> | Output.Output<Redacted.Redacted<string>>;

/** An Anthropic-compatible API one machine serves and others consume. */
export interface Inference {
  url: Output.Output<string>;
  apiKey: Secret;
}

/**
 * CLIProxyAPI running on `compute`: a systemd service on NixOS, a launchd
 * daemon on a Mac. Returns where other machines can reach it.
 */
export const CLIProxyAPI = (
  id: string,
  props: { compute: Machine; apiKey: Secret; port?: number },
) => {
  const port = props.port ?? 8317;
  const values = { alchemix: { cliproxy: { port, apiKeyFile: props.apiKey } } };
  const module = isDarwin(props.compute.Props.system ?? localSystem())
    ? nixModule(cliproxyDarwin, values)
    : nixModule(cliproxyNixos, values);
  return props.compute.bind(id, module).pipe(
    Effect.as({
      inference: {
        url: Output.interpolate`http://${props.compute.address}:${port}`,
        apiKey: props.apiKey,
      } satisfies Inference,
    }),
  );
};

/**
 * Claude Code in a user's home, pointed at `inference`. A home-manager
 * module, so it works the same on NixOS, a Mac or any Linux with Nix.
 */
export const ClaudeCode = (id: string, props: { home: Home; inference: Inference }) =>
  props.home.bind(
    id,
    nixModule(claudeCode, {
      alchemix: {
        claudeCode: { baseUrl: props.inference.url, apiKeyFile: props.inference.apiKey },
      },
    }),
  );
