import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import claudeCode from "../modules/claude-code.nix";
import cliproxyapi from "../modules/cliproxyapi.nix";
import { type Machine, nixModule } from "./Machine.ts";

type Secret = Redacted.Redacted<string> | Output.Output<Redacted.Redacted<string>>;

/** An Anthropic-compatible API one machine serves and others consume. */
export interface Inference {
  url: Output.Output<string>;
  apiKey: Secret;
}

/**
 * CLIProxyAPI running on `compute`. Contributes `modules/cliproxyapi.nix` to
 * that machine and returns where other machines can reach it.
 */
export const CLIProxyAPI = (
  id: string,
  props: { compute: Machine; apiKey: Secret; port?: number },
) => {
  const port = props.port ?? 8317;
  return props.compute
    .bind(
      id,
      nixModule(cliproxyapi, { alchemix: { cliproxy: { port, apiKeyFile: props.apiKey } } }),
    )
    .pipe(
      Effect.as({
        inference: {
          url: Output.interpolate`http://${props.compute.address}:${port}`,
          apiKey: props.apiKey,
        } satisfies Inference,
      }),
    );
};

/**
 * Claude Code on `compute`, pointed at `inference`. Its module depends on
 * the proxy's machine address, so Alchemy deploys that machine first.
 */
export const ClaudeCode = (id: string, props: { compute: Machine; inference: Inference }) =>
  props.compute.bind(
    id,
    nixModule(claudeCode, {
      alchemix: {
        claudeCode: { baseUrl: props.inference.url, apiKeyFile: props.inference.apiKey },
      },
    }),
  );
