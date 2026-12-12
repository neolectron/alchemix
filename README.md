# alchemix

A proof of concept: a **Nix provider for [Alchemy](https://github.com/alchemy-run/alchemy)**
(Infrastructure as Effects).

Alchemy describes the graph across machines and services. Nix builds what
each machine runs. Service resources don't touch machines directly. They
contribute a NixOS module to their `compute` machine, and each machine is
deployed as **one** system build and **one** atomic switch.

```ts
const server = yield* Nix.Machine("server", { configuration: "vm/server.nix", ssh: { host, port: 2201 }, address: "192.168.77.10" });
const laptop = yield* Nix.Machine("laptop", { configuration: "vm/laptop.nix", ssh: { host, port: 2202 } });

const apiKey = yield* Alchemy.makeRandom("proxy-api-key", { bytes: 24 });
const proxy  = yield* Nix.CLIProxyAPI("cliproxy", { compute: server, apiKey, port });
yield* Nix.ClaudeCode("claude", { compute: laptop, inference: proxy.inference });
```

`proxy.inference.url` is an Alchemy Output built from the server's address.
The laptop's module consumes it, so Alchemy deploys the server first and
redeploys the laptop when the proxy's port changes.

See [alchemy.run.ts](alchemy.run.ts).

## How `Nix.Machine` works

[src/Machine.ts](src/Machine.ts) implements Alchemy's provider contract:

| Hook        | What it does |
|-------------|--------------|
| `reconcile` | Generates `system.nix` = base configuration + bound modules, runs `nix-build` locally, writes secrets on the machine, compares the built toplevel with `/run/current-system`. Same hash: no switch. Different: `nix copy` + `switch-to-configuration switch`. |
| `read`      | SSHes in and reports `readlink /run/current-system`. A rollback done on the machine shows up as drift. |
| `delete`    | Converges to the base configuration with no modules, and removes secrets. |

Services ([src/Services.ts](src/Services.ts)) are `machine.bind(id, nixModule(file, args, secrets))`.
Modules live in [modules/](modules): plain NixOS modules, called with JSON args.

**Secrets** (the API key) are written by Alchemy to `/var/lib/alchemix/secrets/<service>/<name>`
(root, 0600). Modules only see the path, so secrets never land in `/nix/store`.

## End-to-end test

```sh
pnpm install
pnpm test:e2e      # vitest run
```

It boots two throwaway NixOS VMs with QEMU/KVM ([vm/](vm)). Each VM has its
own Nix store and SSH, and the two share a private `192.168.77.0/24` link.
Then it runs the real `alchemy` CLI against them:

| Test | Proves |
|------|--------|
| create | Both machines switch. CLIProxyAPI is active on the server. The laptop's config holds the server's URL. Curl from the laptop: 401 without the key, 200 with it. `claude --version` works. |
| secrets | Same key on both machines. Not found anywhere in either system closure. |
| no-op | Unchanged stack: `Done: 0 succeeded`, no new system generation. |
| same build hash | `deploy --force`: builds, finds the same toplevel, does not switch, service not restarted. |
| update | `PROXY_PORT=8318`: server switches first, then the laptop. New port answers 200, old port is closed. |
| drift | Manual rollback on the server → `alchemy drift` reports `[server] update` (exit 2) and changes nothing → `drift --repair` switches back, proxy answers again. |
| destroy | Both machines back on their booted base system. Service unit gone, secrets removed, `claude` gone. |

Last run: **7/7 passed in 112 s**.

## TypeScript 7.1 `.nix` content mapper

[content-mapper/](content-mapper) proves `import cliproxy from "./cliproxy.nix"`
type-checks with `typescript@7.1.1-rc`. The type comes from the module's
`options`, evaluated by real Nix (`lib.evalModules`). Wrong types, wrong enum
values and missing required options are errors that point into the `.nix` file.
See its [README](content-mapper/README.md).

## Not proven / limits

- **Content mapper isn't wired into the provider yet.** The provider takes module paths and untyped args. The mapper gives types only; runtime still needs the file path or text.
- **Only NixOS over SSH as root.** No nix-darwin, no home-manager, no non-root deploy.
- **Builds run locally** and are copied with `--no-check-sigs`. No remote builders, no binary cache signing.
- **Accounts/logins** (`Claude.Account` from the tweet) aren't implemented. Here the "account" is a random API key.
- **Base configuration** is passed as a file path. A real machine would need its hardware config, and `delete` returns to that base instead of uninstalling anything else.
- Module and its args are content-hashed, but changes to the base configuration or nixpkgs are only picked up with `--force` or when another input changes.
- Built on `alchemy@2.0.0-beta.88`; provider APIs may change.
