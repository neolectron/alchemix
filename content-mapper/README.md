# .nix content mapper for TypeScript 7.1 (PoC)

**Result: it works with the published npm RC.** `import cliproxy from "./cliproxy.nix"`
type-checks with `typescript@7.1.1-rc` (`npm i -D typescript@rc`). The import's type comes
from the module's `options`, evaluated by real Nix (`lib.evalModules`), not a text parser.
Type errors in `.ts` point back to the option names in the `.nix` file.

## How it works

TS 7.1 content mappers ([write-up in microsoft/typescript-go#4712](https://github.com/microsoft/typescript-go/pull/4712)):

- `tsconfig.json` → `"contentMappers": [{ "package": "nix-content-mapper", "extensions": [".nix"] }]`
- The package's `package.json` has `"typescript": { "contentMapper": { "exec": ["node", "./mapper.mjs"] } }`.
- tsc starts that process and talks JSON-RPC 2.0 over stdio, with LSP-style `Content-Length` framing.
  The methods are `initialize`, `openProject`, `transform` and `closeProject`. `transform`
  receives `{ fileName, content }` and returns `{ text, extension: ".ts", mappings?, diagnostics? }`.
- Mappings are `[virtualStart, virtualLength, originalStart, originalLength, kind]`.

`nix-content-mapper/mapper.mjs` handles `transform` like this:

1. It runs `nix-instantiate --eval --json --strict options.nix --arg file <path>`.
   [`options.nix`](nix-content-mapper/options.nix) calls `lib.evalModules` with
   `<nixpkgs/lib>`, `_module.check = false` and a throwing `pkgs` stub. It walks
   `eval.options` and returns each option's type tree, whether it has a default, its
   description and its declaration position.
2. It maps the Nix types to TS:
   - `bool` → `boolean`
   - `str` and its variants, `path` and `package` → `string`
   - `int*`, `port`, `float` → `number`
   - `enum` → a union of literals
   - `listOf` → `Array<…>`
   - `attrsOf` → an index signature
   - `nullOr` → `… | null`
   - `either` → a union
   - `submodule` → a nested object
   - anything else → `unknown`

   Options that have a default become optional (`?`).
3. It emits `export interface Options {…}` and a default export typed
   `{ kind: "nixos-module"; fileName; __options?: Options }`. `__options` is a phantom
   field, so it carries the options type without holding a value.
4. It span-maps every TS property name to that option's name in the `.nix` file. Nix gives
   the `declarationPositions` line, and a regex finds the `name =` that follows it.
5. If Nix evaluation fails, it returns a mapper diagnostic placed at the innermost stack
   frame inside the `.nix` file.

The generated virtual TS (`node nix-content-mapper/mapper.mjs --print $PWD/example/cliproxy.nix`):

```ts
export interface Options {
  services: {
    cliproxy: {
      /** Client API keys accepted by the proxy (required, no default). */
      apiKeys: Array<string>;
      dataDir?: string | null;
      /** Whether to enable the CLIProxyAPI server. */
      enable?: boolean;
      extraEnv?: { [name: string]: string };
      /** Address to bind. */
      host?: string;
      logLevel?: "debug" | "info" | "warn" | "error";
      /** TCP port the proxy listens on. */
      port?: number;
    };
  };
}
declare const module: { readonly kind: "nixos-module"; readonly fileName: "cliproxy.nix"; readonly __options?: Options };
export default module;
```

## Commands and captured output

Requirements: Node 24 and Nix with `<nixpkgs>` on `NIX_PATH`. Run `npm install` here first.
It installs `typescript@7.1.1-rc` and links `./nix-content-mapper`.

**Good file only** ([main.ts](example/main.ts) + [alchemix.ts](example/alchemix.ts)):

```
$ cd example && ../node_modules/.bin/tsc --runExternalCode --noEmit -p tsconfig.good.json; echo $?
0
```

(about 0.36 s wall time, including one `nix-instantiate`)

**Whole project, including [bad.ts](example/bad.ts):**

```
$ ../node_modules/.bin/tsc --runExternalCode --noEmit -p .
bad.ts:8:7 - error TS2322: Type 'string' is not assignable to type 'number'.
8       port: "8317",
        ~~~~
  cliproxy.nix:10:5 - The expected type comes from property 'port' which is declared here on type '{ apiKeys: string[]; ... port?: number | undefined; }'
    10     port = mkOption {
           ~~~~

bad.ts:9:7 - error TS2322: Type '"verbose"' is not assignable to type '"debug" | "error" | "info" | "warn" | undefined'.
  cliproxy.nix:22:5 - The expected type comes from property 'logLevel' which is declared here ...
    22     logLevel = mkOption {
           ~~~~~~~~

bad.ts(15,59): error TS2741: Property 'apiKeys' is missing in type '{ enable: true; }' but required in type '{ apiKeys: string[]; ... }'.
exit=2
```

**Without the flag:**

```
tsconfig.json(10,3): error TS18068: Content mappers require the '--runExternalCode' command line flag to be enabled.
main.ts(1,22): error TS2307: Cannot find module './cliproxy.nix' or its corresponding type declarations.
```

**Broken Nix** ([example-nix-error/broken.nix](example-nix-error/broken.nix), which uses `lib.types.prot`):

```
$ cd example-nix-error && ../node_modules/.bin/tsc --runExternalCode --noEmit -p .
broken.nix(5,14): error nix1: nix evaluation failed: error: attribute 'prot' missing (Did you mean port?)
```

**Protocol trace** (`TS_CONTENT_MAPPER_DEBUG=1`): `initialize` → `{positionEncoding:"utf-16", diagnosticSource:"nix"}`,
then `openProject`, then `transform` (cliproxy.nix with its full content), then `closeProject`.

## Limits / not proven

- **RC software.** It was tested only with `typescript@7.1.1-rc` on 2026-12-13. The protocol has
  already changed once (microsoft/TypeScript#63936).
- **Types only, no runtime value.** Content-mapped files are never emitted to JS. At runtime,
  `import x from "./cliproxy.nix"` does nothing in Node or Bun unless a loader or bundler plugin
  provides it. To ship the module text you need one of these:
  - `import text from "./cliproxy.nix" with { type: "text" }` with a runtime that supports it, plus
    a separate import (or the same import, if the TS side is adjusted) for the types
  - a loader that returns `{ kind, fileName, text }`

  The virtual type and the runtime loader must agree. I did not do that here.
- **Phantom type.** `__options?: Options` exists only so the type can be carried. alchemix code
  reads it through `NixModule<O>` and `NoInfer<O>` (see `alchemix.ts`). Without `NoInfer`, `O`
  would also be inferred from the props literal, and a missing required option would not be reported.
- **Option tree, not "props".** The type is the full `options` tree (`services.cliproxy.*`). A
  resource API would probably want only the leaf set; that is easy to emit as a second export.
- **Nix must be available, and evaluation is impure.** The mapper uses `<nixpkgs/lib>` from `NIX_PATH`.
  It does not declare `dynamicConfig`, so a different nixpkgs does not invalidate `--incremental` caches.
  Modules that need `pkgs` while declaring options (for example `default = pkgs.foo` is fine because it
  is lazy, but `imports` that depend on `pkgs` are not) will fail. Options from `imports` of other files
  are included, but only names declared in this file get span mappings.
- **Type mapping is shallow.** `package`, `path` and `str` all become `string`. Any type not listed
  above becomes `unknown`. `int` ranges and `port` bounds are not enforced.
- **Editor / LSP not tested.** The write-up says VS Code works with workspace trust plus
  content-mapper permission. I only tested the CLI. For an unsaved buffer, the mapper evaluates the
  buffer text with `--arg file "<text>"` and relative paths resolved from the file's directory.
  I checked that evaluating text this way works with the bare `options.nix` call. The mapper
  path itself is untested: positions are lost there, and a regex falls back to the first `name =`.
- **Spans.** Only property names are mapped. Errors in the synthetic parts of the virtual file
  appear as "generated by the content mapper" snippets. Each transform starts a new `nix-instantiate`
  (about 0.3 s).

## Files

- [package.json](package.json): dev deps (`typescript@rc`, local mapper) and `check` scripts
- [nix-content-mapper/package.json](nix-content-mapper/package.json): the `typescript.contentMapper` manifest
- [nix-content-mapper/mapper.mjs](nix-content-mapper/mapper.mjs): the JSON-RPC stdio server, the Nix→TS type mapping and the span maps
- [nix-content-mapper/options.nix](nix-content-mapper/options.nix): `lib.evalModules` option extractor
- `example/`: [tsconfig.json](example/tsconfig.json), [tsconfig.good.json](example/tsconfig.good.json), [cliproxy.nix](example/cliproxy.nix), [alchemix.ts](example/alchemix.ts), [main.ts](example/main.ts), [bad.ts](example/bad.ts)
- `example-nix-error/`: [broken.nix](example-nix-error/broken.nix), [main.ts](example-nix-error/main.ts), plus copies of tsconfig.json and alchemix.ts
