// Node module hook: `import m from "./x.nix"` evaluates to the module's
// identity, `{ kind: "nixos-module", fileName }`. Types come from the
// TypeScript content mapper (nix-content-mapper); at runtime only the path
// matters, because Nix evaluates the file itself.
//
// Load it before the stack: NODE_OPTIONS="--import ./src/register.mjs".
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".nix")) return nextLoad(url, context);
    const module = { kind: "nixos-module", fileName: fileURLToPath(url) };
    return {
      format: "module",
      shortCircuit: true,
      source: `export default ${JSON.stringify(module)};`,
    };
  },
});
