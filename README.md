# alchemix

[![ci](https://github.com/neolectron/alchemix/actions/workflows/ci.yml/badge.svg)](https://github.com/neolectron/alchemix/actions/workflows/ci.yml)

A proof of concept: a **Nix provider for [Alchemy](https://github.com/alchemy-run/alchemy)**
(Infrastructure as Effects).

Alchemy describes the graph across machines and services. Nix builds what
each machine runs. Service resources don't touch machines directly. They
contribute a NixOS module to their `compute` machine, and each machine is
deployed as **one** system build and **one** atomic switch.

```ts
const server = yield* Nix.Machine("server", { configuration: "vm/server.nix", ssh: { host, port: 2201, hostKey }, address: "192.168.77.10", signingKey });
const laptop = yield* Nix.Machine("laptop", { configuration: "vm/laptop.nix", ssh: { host, port: 2202, hostKey }, signingKey });

const apiKey = yield* Alchemy.makeRandom("proxy-api-key", { bytes: 24 });
const proxy  = yield* Nix.CLIProxyAPI("cliproxy", { compute: server, apiKey, port });
yield* Nix.ClaudeCode("claude", { compute: laptop, inference: proxy.inference });
```

`proxy.inference.url` is an Alchemy Output built from the server's address.
The laptop's module consumes it, so Alchemy deploys the server first and
redeploys the laptop when the proxy's port changes.

See [alchemy.run.ts](alchemy.run.ts).

```mermaid
flowchart LR
  key[Alchemy.Random<br/>proxy-api-key] --> proxy
  subgraph server [Nix.Machine server]
    proxy[CLIProxyAPI<br/>modules/cliproxyapi.nix]
  end
  subgraph laptop [Nix.Machine laptop]
    claude[ClaudeCode<br/>modules/claude-code.nix]
  end
  proxy -- "inference.url (Output)" --> claude
  key --> claude
  server -. "1 build + 1 switch" .-> vmS[(NixOS over SSH)]
  laptop -. "1 build + 1 switch" .-> vmL[(NixOS over SSH)]
```

## Quickstart

Needs Linux with KVM, Nix, Node ≥ 24.11.1 and pnpm.

```sh
pnpm install
pnpm test            # type tests, no VMs (~2 s)
./vm/up.sh           # boot the two test VMs
pnpm run deploy --stage dev
pnpm run plan --stage dev    # Plan: no changes
pnpm run destroy --stage dev
./vm/down.sh
```

## Typed `.nix` modules

Each service is a plain NixOS module that declares its own options
([modules/cliproxyapi.nix](modules/cliproxyapi.nix)):

```nix
options.alchemix.cliproxy = {
  port       = lib.mkOption { type = lib.types.port; default = 8317; };
  apiKeyFile = lib.mkOption { type = lib.types.str; };
};
```

TypeScript imports the file directly, and the option types become the
service's input types ([src/Services.ts](src/Services.ts)):

```ts
import cliproxyapi from "../modules/cliproxyapi.nix";

compute.bind(id, nixModule(cliproxyapi, { alchemix: { cliproxy: { port, apiKeyFile: apiKey } } }));
//                                                     port: "8317"  -> TS2322
//                                                     no apiKeyFile -> TS2741
```

- **Types:** [nix-content-mapper/](nix-content-mapper) is a TypeScript 7.1
  content mapper. For each `.nix` file it runs `lib.evalModules` with the
  pinned nixpkgs and emits the option tree as a TS type (`port` → `number`,
  `enum` → union, no default → required). It needs `tsc --runExternalCode`
  (`pnpm typecheck`).
- **Runtime:** [src/register.mjs](src/register.mjs) is a Node module hook
  that turns a `.nix` import into `{ kind, fileName }`. The `pnpm run deploy` /
  `plan` / `drift` / `destroy` scripts load it via `NODE_OPTIONS`
  (`pnpm run`, since `pnpm deploy` is a pnpm builtin).
- **Secrets:** any `Redacted` value is written to a root-only file on the
  machine (`/var/lib/alchemix/secrets/<service>/<option path>`), and the
  option is set to that file's path. Secrets never land in `/nix/store`.

## How `Nix.Machine` works

[src/Machine.ts](src/Machine.ts) implements Alchemy's provider contract:

| Hook        | What it does |
|-------------|--------------|
| `diff`      | Evaluates base configuration + bound modules to a derivation (no build) and compares it with the one last deployed. So editing the machine's base config or bumping nixpkgs plans an update, without `--force`. Machines that only consume this one's address stay `noop`. |
| `reconcile` | Builds that derivation locally, writes secrets, and compares the result with `/run/current-system`. Same: no switch. Different: sign, copy, `switch-to-configuration switch`. |
| `read`      | SSHes in and reports `readlink /run/current-system`. A rollback done on the machine shows up as drift. |
| `delete`    | Converges to the base configuration with no modules, and removes secrets. |

**Pinned host keys.** `ssh.hostKey` is required. SSH runs with strict host
key checking against that one key, so a deploy never talks to an impostor.

**Signed closures.** Each machine trusts one public key
(`nix.settings.trusted-public-keys`, `require-sigs = true`). `Nix.Machine`
takes the matching `signingKey`, signs the closure into a local binary cache
(`.alchemix/cache`), and copies from there. No `--no-check-sigs`.

## End-to-end test

```sh
pnpm test:e2e      # type tests + everything on fresh VMs
```

CI runs the same suite on GitHub Actions (KVM runner):
[.github/workflows/ci.yml](.github/workflows/ci.yml).

It boots two throwaway NixOS VMs with QEMU/KVM ([vm/](vm)). Each VM has its
own Nix store and SSH, and the two share a private `192.168.77.0/24` link
(a QEMU multicast socket).
Then it runs the real `alchemy` CLI against them:

| Test | Proves |
|------|--------|
| types (`pnpm test`) | The project typechecks against its `.nix` modules; [test/types/bad.ts](test/types/bad.ts) fails with exactly its 3 mistakes; without `--runExternalCode` the import doesn't typecheck. |
| create | The server switches first (the laptop needs its address), then the laptop.  CLIProxyAPI is active on the server. The laptop's config holds the server's URL. Curl from the laptop: 401 without the key, 200 with it. `claude --version` works. |
| secrets | Same key on both machines. Not found anywhere in either system closure. |
| signatures | Deployed systems carry the `alchemix-1` signature. Copying an unsigned path to a machine is refused ("lacks a signature by a trusted key"). |
| no-op | Unchanged stack: `Done: 0 succeeded`, no new system generation. |
| same build hash | `deploy --force`: builds, finds the same toplevel, does not switch, service not restarted. |
| update | `PROXY_PORT=8318`: both machines switch (in parallel: the new URL is known at plan time). New port answers 200, old port is closed. |
| base change | Editing `vm/server.nix` (not an Alchemy input) plans `[server] update`, `[laptop] noop`, and switches the server. Reverting switches it back. |
| drift | Manual rollback on the server → `alchemy drift` reports `[server] update` (exit 2) and changes nothing → `drift --repair` switches back, proxy answers again. |
| host key | Pinning the wrong host key: `deploy --force` fails with "cannot reach … Host key verification failed" and changes nothing. Back to the right key, deploying works and switches nothing. |
| remove a service | Dropping `ClaudeCode` from the stack: `[laptop/claude] unbind`, the laptop switches without it, its secret is deleted, the server is untouched. |
| destroy | Both machines back on their booted base system. Service unit gone, secrets removed, `claude` gone. |

Last local run: **14/14 passed** (11 e2e on fresh VMs + 3 type tests) in 183 s.

## Not proven / limits

- **TypeScript 7.1 is an RC**, and content mappers need `--runExternalCode`. Editor support (VS Code) is untested. The mapper only maps option names back to the `.nix` file, and unknown Nix types become `unknown`.
- **The `.nix` import needs the Node hook** (`NODE_OPTIONS`). Alchemy has no config to register it itself.
- **Option values are the whole option tree** (`{ alchemix: { cliproxy: … } }`), and one module file can be bound once per machine.
- **Only NixOS over SSH as root.** No nix-darwin (can't be tested on this host), no home-manager, no non-root deploy.
- **Builds run locally.** No remote builders. The signing cache under `.alchemix/cache` holds full closures (≈600 MB here).
- **Plans evaluate Nix**, so `alchemy plan` takes a few seconds per machine.
- **Accounts/logins** (`Claude.Account` from the tweet) aren't implemented. Here the "account" is a random API key.
- **Host keys of the test VMs** are recorded by `vm/up.sh` with `ssh-keyscan` (trust on first use). A real machine's key should come from its own configuration.
- **Base configuration** is passed as a file path. A real machine would need its hardware config, and `delete` returns to that base instead of uninstalling anything else.
- Built on `alchemy@2.0.0-beta.88`; provider APIs may change.
