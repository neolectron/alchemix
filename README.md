# alchemix

[![ci](https://github.com/neolectron/alchemix/actions/workflows/ci.yml/badge.svg)](https://github.com/neolectron/alchemix/actions/workflows/ci.yml)

A proof of concept: a **Nix provider for [Alchemy](https://github.com/alchemy-run/alchemy)**
(Infrastructure as Effects).

Alchemy describes the graph across machines, users and services. Nix builds
what each of them runs. Three kinds of target, all first class:

| Resource | What it manages | Deployed as |
|---|---|---|
| `Nix.Machine` (`system: "x86_64-linux"`…) | a **NixOS** host | root, over SSH or locally |
| `Nix.Machine` (`system: "aarch64-darwin"`…) | a **Mac** with **nix-darwin** | root, over SSH or locally (`sudo -n`) |
| `Nix.Home` | one user's **home-manager** home, on any of the above or any Linux with Nix | that user, never root |

Service resources don't touch targets directly. They contribute a module to
their machine or home, and each target is deployed as **one** build and
**one** atomic activation.

```ts
const server = yield* Nix.Machine("server", { configuration: "vm/server.nix", ssh: { host, port: 2201, hostKey }, address: "192.168.77.10", signingKey });
const laptop = yield* Nix.Machine("laptop", { configuration: "vm/laptop.nix", ssh: { host, port: 2202, hostKey }, signingKey });

const apiKey = yield* Alchemy.makeRandom("proxy-api-key", { bytes: 24 });
const proxy  = yield* Nix.CLIProxyAPI("cliproxy", { compute: server, apiKey, port });
const alice  = yield* Nix.Home("alice", { on: laptop, user: "alice" });
yield* Nix.ClaudeCode("claude", { home: alice, inference: proxy.inference });
```

`proxy.inference.url` is an Alchemy Output built from the server's address.
Alice's home-manager module consumes it, so Alchemy deploys the server first
and re-activates her home when the proxy's port changes.

See [alchemy.run.ts](alchemy.run.ts) (two NixOS machines over SSH) and
[darwin.run.ts](darwin.run.ts) (the same services on the Mac Alchemy runs on:
nix-darwin for the system, home-manager for the current user).

```mermaid
flowchart LR
  key[Alchemy.Random<br/>proxy-api-key] --> proxy
  subgraph server [Nix.Machine server]
    proxy[CLIProxyAPI<br/>modules/nixos/cliproxyapi.nix]
  end
  subgraph laptop [Nix.Machine laptop]
    subgraph alice [Nix.Home alice]
      claude[ClaudeCode<br/>modules/home/claude-code.nix]
    end
  end
  proxy -- "inference.url (Output)" --> claude
  key --> claude
  server -. "1 build + 1 switch (root)" .-> vmS[(NixOS over SSH)]
  alice -. "1 build + 1 activate (as alice)" .-> vmL[(home-manager over SSH)]
```

## Quickstart

Linux with KVM, Nix, Node ≥ 24.11.1 and pnpm:

```sh
pnpm install
pnpm gen             # generate Nix types (~100 s once, cached)
pnpm test            # type tests, no VMs (~2 s)
./vm/up.sh           # boot the two test VMs
pnpm run deploy --stage dev
pnpm run plan --stage dev    # Plan: no changes
pnpm run destroy --stage dev
./vm/down.sh
```

On a Mac with Nix (and passwordless `sudo` for the system activation):

```sh
pnpm install
pnpm gen             # generate Nix types (~100 s once, cached)
pnpm run deploy --config darwin.run.ts --stage dev
pnpm run destroy --config darwin.run.ts --stage dev
```

## No `.nix` files: typed Nix in TypeScript

A home or a machine can be written entirely in TypeScript. Keys, values and
packages are typed from the pinned sources themselves, so the editor
completes them and `tsc` rejects mistakes
([features/terminal.ts](features/terminal.ts) ports the home-manager half of
`neolectron/nixfiles`' `modules/dev/terminal.nix`):

```ts
import { flakes, getExe, mkDefault, mkOrder, nix, pkgs, type HomeConfig } from "../src/index.ts";

export const terminal = (home: string): HomeConfig => ({
  home: { packages: [flakes.zerofetch.default, pkgs.eza, pkgs.p7zip, greet] },
  programs: {
    tmux: { enable: true, keyMode: mkDefault("vi"), historyLimit: mkDefault(50000) },
    zsh: {
      enable: true,
      initContent: mkOrder(1500, nix`if [[ -o interactive ]]; then ${getExe(flakes.zerofetch.default)}; fi\n`),
    },
  },
});

yield* Nix.Home("alice", { on: laptop, user: "alice", config: terminal("/home/alice"), packages: ["jq", "ripgrep"] });
```

| You type | You get |
|---|---|
| `pkgs.` | all 25,134 nixpkgs packages (and 307 sets); hover shows description and version |
| `"ripgrep"` in `packages` | a `PackageName` union: a typo is an error |
| `programs.tmux.` | home-manager's 4,141 options (NixOS: 17,216, nix-darwin: 764), descriptions on hover |
| `keyMode: "` | `"emacs" \| "vi"` (enums become unions) |
| `flakes.zerofetch.` | the packages that flake exports, locked in [generated/flakes.lock.json](generated/flakes.lock.json) |
| `mkDerivation({ pname, version, src, buildPhase, … })` | a custom package built by stdenv ([features/packages.ts](features/packages.ts)) |

How it works:

- **Generator** ([gen/generate.mjs](gen/generate.mjs), `pnpm gen`) evaluates the
  pinned nixpkgs, home-manager and nix-darwin once (≈100 s cold, cached per
  pin) and writes `generated/*.ts`. Flake inputs go in
  [gen/flakes.json](gen/flakes.json); `pnpm gen flakes --update` re-locks them.
- **Runtime:** `pkgs.x` is a proxy returning `{ __nix: "pkgs.x" }`; `mkForce`,
  `mkDefault`, `mkOrder`, `getExe`, `` nix`…` ``, `raw("…")` are plain data too,
  so they travel through Alchemy props, state and diffs.
  [src/nix.ts](src/nix.ts) renders the config to a module, which the
  provider imports next to the base configuration. Same `drvPath` diff,
  drift and signing as file modules.
- **Cost:** `tsc` on the whole project (generated types ≈25 MB, mostly NixOS,
  plus the four imported flakes, 332 files of typed modules) takes ≈1.5 s and 700 MB. `pkgs.` completion over LSP answers in
  under a second.

Proven by tests: [test/types.test.ts](test/types.test.ts) (11 expected
errors, incl. `pkgs.ezaa` → "Did you mean 'eza'?"),
[test/completion.test.ts](test/completion.test.ts) (drives the real
`tsc --lsp`: `pkgs.` completion, tmux options, enum values, hover), and the
e2e test "TypeScript-only config", which deploys the port to alice on the VM
and checks the tmux/zsh/starship files, every binary including `0fetch`
from the flake, and the two TS-built packages.

**A bug the port found in nixfiles:** `programs.zsh.shellAliases = lib.mkDefault {…}`
never applies. home-manager sets `programs.zsh.shellAliases = home.shellAliases`
at normal priority, which beats `mkDefault`, so `ll`/`la` are empty. Types
can't catch priority conflicts; the e2e test did.

### Typed modules: whole systems in TypeScript, third-party options included

`module.nixos(…)`, `module.home(…)`, `module.darwin(…)` are modules written
in TypeScript, each a function of its arguments. Their body is checked
against the option types; `config` reads options back typed, `pkgs` lists
packages. The arguments a module reads become its Nix lambda's
(`({ config, pkgs }) =>` renders `{ config, pkgs, ... }:`); one that reads
none (`() => ({ … })`) is a plain attrset. The class is in the type: a home
module in a NixOS machine's `imports` is a type error.
[examples/stack.ts](examples/stack.ts) is a whole setup (NixOS workstation
with niri, a Mac, homes, an AI proxy) as one stack; its workstation,
[examples/workstation.ts](examples/workstation.ts), is evaluated by the tests:

```ts
const shell = module.home(({ config, pkgs }) => ({
  home: { packages: [pkgs.ripgrep] },
  programs: {
    niri: { settings: { input: { keyboard: { xkb: { layout: "fr" } } }, "prefer-no-csd": true } },
    git: mkIf(config.xdg.enable, { enable: true }),
  },
  xdg: { enable: true, configFile: { "hello.txt": { text: nix`home is ${config.home.homeDirectory}` } } },
}));

yield* Nix.NixOS("workstation", {
  imports: [hardware, desktop],
  config: { networking: { hostName: "workstation" }, system: { stateVersion: "26.11" } },
  homes: { alice: [shell] }, // home-manager wired in for you
});
```

`homes` imports the pinned home-manager NixOS / nix-darwin module itself
(`useGlobalPkgs`, `useUserPackages` and `home.stateVersion` as defaults);
an adopted configuration keeps its own.

**Where the types come from.** Never from your configuration: from the
module declarations of what you depend on. The pinned nixpkgs, home-manager
and nix-darwin, plus every module exported by every flake in
[gen/flakes.json](gen/flakes.json): add `"niri": "github:sodiboo/niri-flake"`,
run `pnpm gen flakes`, and `programs.niri.settings.…` completes. Each locked
flake's modules are evaluated once per revision (and, for flakes that define
configurations, the modules those import) into
`generated/flake-options/<flake>.json` (committed, like a lock), then merged
with the pinned trees into `generated/options.ts` (`NixosOptions`,
`HomeOptions`, `DarwinOptions`; `config` of `Nix.Machine` / `Nix.Home` uses them too).

**What is checked**, all with the usual "Did you mean …?":
option names at any depth, including inside `mkIf` / `mkMerge` / `letIn`
(`mkIf`… take the type of where they go: `xdg: mkIf(c, { … })` is checked as
`xdg`); values (`enable: mkDefault("yes")`, enum `"vim"`); reads
(`config.home.homeDirectorz`, a string read where a boolean goes); packages.

Proven by [test/scratch.test.ts](test/scratch.test.ts): niri's types come
only from the niri flake's modules; the workstation evaluates to a NixOS
system and its values read back from Nix (the `/etc` text built from
`config.networking.hostName`, niri's generated KDL with `layout "fr"`);
eight mistakes in [test/types/typed-bad.ts](test/types/typed-bad.ts) (a
home module in a NixOS machine included) are each an error on their line. The VM e2e test deploys typed modules to the
server and to alice and reads the files they render.

### Notes from executor and typenix

- [executor](https://github.com/UsefulSoftwareCo/executor) uses Alchemy only
  for its hosted cloud (Cloudflare, Neon, GitHub, PostHog, Sentry…) plus a few
  custom providers written exactly like `Nix.Machine` (`Resource` +
  `Provider.succeed` with `reconcile`/`read`/`delete`). The `OS.Machine` /
  `Claude.Account` stack in the screenshot isn't in the repo. "Accounts" in
  executor are an app feature (stored API keys / OAuth), not Alchemy resources.
- [typenix](https://github.com/ryanrasti/typenix) takes the other road: a tsgo
  fork that type-checks `.nix` files themselves. It fits keeping
  existing `.nix` files; alchemix removes them. Borrowed from it: typed
  `mkDerivation` attributes and package metadata on hover.
- **No Alchemy change is needed.** Everything is a regular provider. The only
  friction is the Node hook for importing `.nix` files (`NODE_OPTIONS`),
  which a TypeScript-only config doesn't need at all.

## What a deploy does

Alchemy runs your TypeScript; Nix still does all the building. Per machine or home:

1. **Render.** The TypeScript config becomes plain Nix files in
   `.alchemix/build/<id>/`: `entry.nix` (base configuration + module list),
   `_config.nix` (your typed config, rendered), one `.json` per bound `.nix`
   module. Flake packages and modules are `builtins.getFlake "<locked url>"`.
2. **Evaluate** `entry.nix` to a derivation (`nix-instantiate`). `alchemy plan`
   stops here: same `.drv` as last deploy means no change.
3. **Build** it locally (`nix-store --realise`): the system toplevel or the
   home-manager generation, a store path like any `nixos-rebuild build`.
4. **Ship**: sign into `.alchemix/cache`, `nix copy` over SSH (nothing to copy locally).
5. **Activate**: `switch-to-configuration switch` (NixOS), `activate`
   (nix-darwin, home-manager), the same scripts `nixos-rebuild` /
   `darwin-rebuild` / `home-manager switch` run.

The machine never sees TypeScript or the generated files: it gets a store
path, exactly as with `nixos-rebuild --target-host`.

## Any Nix config, as it is

Two layers, so nothing has to be rewritten on day one:

**1. Adopt.** Any `nixosConfigurations.X`, `darwinConfigurations.X` or
`homeConfigurations.X` of a locked flake ([gen/flakes.json](gen/flakes.json))
becomes a `Nix.Machine` / `Nix.Home`, names typed from what the flake defines:

```ts
yield* Nix.Machine("studio", { adopt: flakeConfiguration("christopher", "darwin", "studio"), ssh, signingKey });
yield* Nix.Home("me", { adopt: flakeConfiguration("astahmer", "home", "cachyos"), user: "me" });
```

Services, `config` and `packages` still go on top (`extendModules`).
[test/adopt.test.ts](test/adopt.test.ts): all 10 configurations of 4 repos
(neolectron, Vincent-HD, astahmer, Christopher2K; NixOS, nix-darwin, standalone
home-manager) evaluate to **exactly** the flake's own derivation. A config
that is broken upstream (astahmer's `workstation` builds a Swift package during
evaluation, and it fails) fails the same way through alchemix.

**2. Import.** `pnpm run import <flake>` (`pnpm run`, since `pnpm import` is
a pnpm builtin that rewrites the lockfile) converts **every `.nix` file** of a
flake to TypeScript under `features/<flake>/`, one `.ts` per `.nix`:
`flake.nix`, hosts, flake-parts features, plain module files
(`imports = [ ./hardware-configuration.nix ]`), packages. Any layout, not
only flake-parts. [import/](import): a Nix parser over
`nix-instantiate --parse`, then every construct gets its TypeScript form
([src/nix.ts](src/nix.ts)):

| Nix | TypeScript |
|---|---|
| `pkgs.eza`, `lib.mkDefault x`, `lib.mkIf c x` | `pkgs.eza`, `mkDefault(x)`, `mkIf(c, x)` (typed packages) |
| `config.home.homeDirectory`, `inputs.self` | `v.config.home.homeDirectory`, `v.inputs.self` |
| `{ pkgs, lib, ... }: body`, `x: body` | `lam({ formals: ["pkgs", "lib"], ellipsis: true }, body)`, `lam("x", body)` |
| `let a = 1; inherit (x) b; in body` | `letIn([["a", 1], ["b", v.x.b]], body)` |
| `f a b`, `a // b`, `if c then t else e` | `call(v.f, a, b)`, `op(a, "//", b)`, `ifElse(c, t, e)` |
| `"${x}/bin"`, `./hardware.nix`, `./assets/x.png` | `` nix`${v.x}/bin` ``, `path("./hardware.nix")`, `source("assets/x.png")` |

Variables (`v.x`) render back to the same names, so Nix's own scoping
resolves them: the TypeScript means exactly what the Nix did.

Imported modules are **typed** the same way. The importer places each module
the way Nix reads it (`flake.modules.<class>.x`, `nixosModules.x`, the
`modules` of `nixosSystem` / `darwinSystem` / `homeManagerConfiguration`,
`imports`, `home-manager.users.<u>`, `sharedModules`, across files) and emits
`module.<class>(…)` with `config` / `pkgs` typed. Every imported flake
type-checks with no error, except one real mistake, marked
`@ts-expect-error` and reported by `pnpm run import`: Christopher's darwin
`sound` module sets `home.brews`, which nix-darwin doesn't have. Nothing
evaluates that module, so Nix never said.

| Flake | Typed modules | Typed `config` reads | Untyped variables (`v.x`) | Real mistakes found |
|---|---|---|---|---|
| neolectron/nixfiles | 65 | 16 | 714 | 0 |
| Vincent-HD/.nixfiles | 96 | 63 | 1,862 | 0 |
| astahmer/nixfiles | 47 | 87 | 1,628 | 0 |
| Christopher2K/nix-config | 61 | 5 | 823 | 1 | Non-Nix files
(assets, package sources) are read from the flake's locked source.
`features/<flake>/index.ts` assembles the files as a flake (`typescriptFlake`):
rendered to `.alchemix/flakes/<flake>-<hash>/` and evaluated with the flake's
own locked inputs ([nix/tree.nix](nix/tree.nix)). Its configurations deploy
like any other:

```ts
import { flake } from "./features/nixfiles/index.ts";
yield* Nix.Machine("frostbit", { adopt: flake.configuration("nixos", "frostbit") });
```

| Flake | `.nix` files → `.ts` | Typed values | Variable references | Raw Nix left |
|---|---|---|---|---|
| neolectron/nixfiles | 76 | 1,705 | 733 | 0 |
| Vincent-HD/.nixfiles | 110 | 2,805 | 1,930 | 0 |
| astahmer/nixfiles | 84 | 2,143 | 1,715 | 0 |
| Christopher2K/nix-config | 62 | 1,300 | 834 | 0 |

(The previous importer handled only flake-parts features and left 214 / 502 /
435 / 169 values as `raw("…")`; hosts and plain module files stayed Nix.)

[test/import.test.ts](test/import.test.ts): for each flake, every file is
TypeScript with no raw Nix left, and **every configuration** (NixOS,
nix-darwin, home-manager) built from the TypeScript is **the same
derivation** as the flake's own. A control changes the TypeScript (release
strings) and the systems change, so the TypeScript is really what gets built.

Getting identical hashes meant matching Nix exactly where it is subtle:
- **Floats**: `--parse` prints `1.0` as `1`; float literals are marked before parsing.
- **Interpolation**: `"${path}/x"` prints as `path + "/x"`, which is path
  concatenation once re-parsed (a different store path); interpolated strings
  are marked and rebuilt. A literal `''${` prints as `"$" + "{"` and must stay literal.
- **Paths**: a `.nix` file or a directory of modules stays relative (it is
  TypeScript too); a package's sources (`src = ./.`, `./. + "/bin/x"`) and
  assets come from the original files, or their hash would change.
- **Import-from-derivation** needs `--read-write-mode` on a fresh store.

## Porting a real config: `neolectron/nixfiles`' frostbit

`pnpm run import nixfiles` turned the whole repository into TypeScript
([features/nixfiles/](features/nixfiles)), the host included
([hosts/frostbit/default.ts](features/nixfiles/hosts/frostbit/default.ts)).
[test/frostbit.test.ts](test/frostbit.test.ts) deploys it as a `Nix.Machine`
and checks it is **the same derivation** as `nixosConfigurations.frostbit`,
the system running on frostbit today. Nothing is built or activated.

## Typed `.nix` modules

Each service is a plain module that declares its own options and its class
([modules/nixos/cliproxyapi.nix](modules/nixos/cliproxyapi.nix),
[modules/darwin/cliproxyapi.nix](modules/darwin/cliproxyapi.nix),
[modules/home/claude-code.nix](modules/home/claude-code.nix)):

```nix
_class = "nixos";   # or "darwin", or "homeManager"
options.alchemix.cliproxy = {
  port       = lib.mkOption { type = lib.types.port; default = 8317; };
  apiKeyFile = lib.mkOption { type = lib.types.str; };
};
```

TypeScript imports the file directly, and the option types become the
service's input types ([src/Services.ts](src/Services.ts)):

```ts
import cliproxyapi from "../modules/nixos/cliproxyapi.nix";

compute.bind(id, nixModule(cliproxyapi, { alchemix: { cliproxy: { port, apiKeyFile: apiKey } } }));
//                                                     port: "8317"  -> TS2322
//                                                     no apiKeyFile -> TS2741
home.bind(id, nixModule(cliproxyapi, …));                // NixOS module in a home -> TS2769
```

The mapper also reads `_class`, so a home-manager module only binds to a
`Nix.Home` and a NixOS/nix-darwin module only to a `Nix.Machine`. Nix would
reject the mismatch too, but only at deploy time; here it's a type error.

- **Types:** [nix-content-mapper/](nix-content-mapper) is a TypeScript 7.1
  content mapper. For each `.nix` file it runs `lib.evalModules` with the
  pinned nixpkgs and emits the option tree as a TS type (`port` → `number`,
  `enum` → union, no default → required) plus the module's class. It needs `tsc --runExternalCode`
  (`pnpm typecheck`).
- **Runtime:** [src/register.mjs](src/register.mjs) is a Node module hook
  that turns a `.nix` import into `{ kind, fileName }`. The `pnpm run deploy` /
  `plan` / `drift` / `destroy` scripts load it via `NODE_OPTIONS`
  (`pnpm run`, since `pnpm deploy` is a pnpm builtin).
- **Secrets:** any `Redacted` value is written to a private file, and the
  option is set to that file's path: root-only under
  `/var/lib/alchemix/secrets/` for machines, owned by the user under
  `~/.local/state/alchemix/secrets/` for homes. Secrets never land in `/nix/store`.

## How `Nix.Machine` and `Nix.Home` work

[src/Machine.ts](src/Machine.ts) and [src/Home.ts](src/Home.ts) implement
Alchemy's provider contract the same way, on top of a shared transport
([src/target.ts](src/target.ts): SSH or local) and module plumbing
([src/modules.ts](src/modules.ts)):

| Hook        | What it does |
|-------------|--------------|
| `diff`      | Evaluates base configuration + bound modules to a derivation (no build) and compares it with the one last deployed. So editing the machine's base config or bumping nixpkgs plans an update, without `--force`. Machines that only consume this one's address stay `noop`. |
| `reconcile` | Builds that derivation locally, writes secrets, and compares the result with what's active. Same: nothing to do. Different: sign, copy, activate. NixOS: `switch-to-configuration switch`. nix-darwin: `activate`. Home: the generation's `activate`, run as the user. |
| `read`      | Reports what's active: `/run/current-system` for machines, the user's `home-manager` profile for homes. A rollback done on the target shows up as drift. |
| `delete`    | Converges to the base configuration with no modules, and removes secrets. |

Builds are evaluated against pinned sources that match each other:
[nixpkgs](nix/nixpkgs.nix), [nix-darwin 26.11](nix/nix-darwin.nix) and
[home-manager release-26.11](nix/home-manager.nix).

**Local targets.** Omit `ssh` to deploy to the machine Alchemy runs on.
System activation goes through `sudo -n`. A local `Nix.Home` must be deployed
by its own user.

**Pinned host keys.** `ssh.hostKey` is required. SSH runs with strict host
key checking against that one key, so a deploy never talks to an impostor.

**Signed closures.** Each machine trusts one public key
(`nix.settings.trusted-public-keys`, `require-sigs = true`). `Nix.Machine`
takes the matching `signingKey`, signs the closure into a local binary cache
(`.alchemix/cache`), and copies from there. No `--no-check-sigs`.

## End-to-end tests

```sh
pnpm test:e2e      # Linux: type tests + everything on fresh NixOS VMs
pnpm test:darwin   # macOS: nix-darwin + home-manager on this Mac (needs sudo)
```

CI runs both on GitHub Actions ([ci.yml](.github/workflows/ci.yml)): the VM
suite on an Ubuntu runner with KVM, the darwin suite on a `macos-15` runner.

### Linux: two NixOS VMs

It boots two throwaway NixOS VMs with QEMU/KVM ([vm/](vm)). Each VM has its
own Nix store and SSH, and the two share a private `192.168.77.0/24` link
(a QEMU multicast socket).
Then it runs the real `alchemy` CLI against them:

| Test | Proves |
|------|--------|
| types (`pnpm test`) | The project typechecks against its `.nix` modules; [test/types/bad.ts](test/types/bad.ts) fails with exactly its 5 mistakes (wrong type, missing option, typo, home-manager module on a machine, NixOS module in a home); without `--runExternalCode` the import doesn't typecheck. |
| create | The server switches first, then alice's home activates (it needs the server's address), deployed as alice over SSH. Her config holds the server's URL. Curl as alice: 401 without the key, 200 with it. `claude --version` works for alice, and `claude` is not installed system-wide. |
| secrets | Same key on the server and in alice's home (owned by alice, mode 600). Not found in either system closure nor in her generation. |
| signatures | Deployed systems and alice's generation carry the `alchemix-1` signature. Copying an unsigned path to a machine is refused ("lacks a signature by a trusted key"). |
| no-op | Unchanged stack: `Done: 0 succeeded`, no new system generation. |
| same build hash | `deploy --force`: builds, finds the same toplevel, does not switch, service not restarted. |
| update | `PROXY_PORT=8318`: the server switches and alice's home re-activates; the laptop's system stays `noop`. New port answers 200, old port is closed. |
| base change | Editing `vm/server.nix` (not an Alchemy input) plans `[server] update`, `[alice] noop`, and switches the server. Reverting switches it back. |
| drift | Manual rollback on the server → `alchemy drift` reports `[server] update` (exit 2) and changes nothing → `drift --repair` switches back, proxy answers again. |
| home drift | Alice activates her previous generation herself → `alchemy drift` reports `[alice] update` only → `drift --repair` re-activates hers. |
| host key | Pinning the wrong host key: `deploy --force` fails with "cannot reach … Host key verification failed" and changes nothing. Back to the right key, deploying works and switches nothing. |
| remove a service | Dropping `ClaudeCode` from the stack: `[alice/claude] unbind`, alice's home re-activates without it, her secret is deleted, both machines `noop`. |
| destroy | Both machines back on their booted base system, alice's home back to an empty generation. Service unit gone, secrets removed, `claude` gone. |

Last local run: **51/51 passed** (VM e2e, type/LSP tests, adoption of 10 configs, import proofs for 4 flakes).

### macOS: nix-darwin + home-manager on the runner

[test/darwin.test.ts](test/darwin.test.ts) deploys [darwin.run.ts](darwin.run.ts)
locally, starting from a Mac that has never run nix-darwin:

| Test | Proves |
|------|--------|
| create | nix-darwin activates; CLIProxyAPI runs as the launchd daemon `org.nixos.cliproxyapi`; the runner user's home-manager home gets Claude Code and the URL; curl: 401 / 200; the secret is the user's, mode 600. |
| no-op | Unchanged stack: `Done: 0 succeeded`. |
| update | New port: the Mac switches and the home re-activates; the new port answers. |
| drift | `darwin-rebuild`-style rollback of the system profile → `drift` reports `[mac] update` → `--repair` switches back. |
| remove a service | `[me/claude] unbind`: the home loses Claude Code and its secret; `[mac] noop`. |
| destroy | The launchd daemon is gone and system secrets are removed. |

## Not proven / limits

- **TypeScript 7.1 is an RC**, and content mappers need `--runExternalCode`. Editor support (VS Code) is untested. The mapper only maps option names back to the `.nix` file, and unknown Nix types become `unknown`.
- **The `.nix` import needs the Node hook** (`NODE_OPTIONS`). Alchemy has no config to register it itself.
- **Option values are the whole option tree** (`{ alchemix: { cliproxy: … } }`), and one module file can be bound once per machine.
- **Machines deploy as root** (SSH as root, or local `sudo -n`). Homes deploy as their user. No `--use-remote-sudo` style deploy for machines.
- **nix-darwin over SSH** shares the code path with NixOS over SSH but only local nix-darwin is tested (CI has no second Mac).
- **Home-manager as a NixOS/nix-darwin module** (`home-manager.users.*`) isn't used: `Nix.Home` is standalone home-manager, so a user's home can change without touching the system.
- **Option types are as good as their declarations:** `types.anything`, `raw`, `functionTo` become `unknown`; `mkMerge`/`mkIf` across features aren't modelled; `strMatching` is a plain string. Priorities (`mkDefault` losing to a normal definition) are invisible to types.
- **Types follow one pinned nixpkgs/home-manager**, not each flake's own inputs; overlays (`pkgs._0fetch`) aren't typed: use `flakes.x.y` instead.
- **The `_class` check reads the module text** (`_class = "…";`); a class computed some other way is seen as "any".
- **Builds run locally.** No remote builders. The signing cache under `.alchemix/cache` holds full closures (≈600 MB here).
- **Plans evaluate Nix**, so `alchemy plan` takes a few seconds per machine.
- **Accounts/logins** (`Claude.Account` from the tweet) aren't implemented. Here the "account" is a random API key.
- **Host keys of the test VMs** are recorded by `vm/up.sh` with `ssh-keyscan` (trust on first use). A real machine's key should come from its own configuration.
- **Base configuration** is passed as a file path (or adopted). A real machine would need its hardware config. `destroy` returns to that base alone: bound services and the resource's own `config`, `packages`, `imports` and `homes` are removed.
- **Types don't follow imports.** The option types include every locked module's options, whether a machine imports that module or not: `programs.niri.enable` type-checks in a home that only got niri's `config` module, and Nix reports it at evaluation. The same with versions: types follow the locked modules, not each flake's own nixpkgs.
- **Untyped parts remain:** `lib.*` and `pkgs` functions (`callPackage`, `writeShellApplication`…), `let` variables and anything outside a module's own arguments (`v.x`) are `any`; flake-parts' own options (`perSystem`, `flake.*`) aren't typed; reads of an option's sub-attributes past a leaf stay untyped.
- **Non-Nix files stay in the original repo.** Assets and package sources (`src = ./.`) are read from the flake's locked source, not copied here; the `.nix` around them is TypeScript and editable.
- **The importer needs a locked flake** (gen/flakes.json); a local checkout must be added as a `path:` / `git+file:` input first.
- **Likely bugs, to fix** (found by reading the code, not reproduced; see [Research: Clan](#research-clan)):
  - **Rotated secrets don't restart their service.** The new file is written, but the system is unchanged, so nothing is switched or restarted.
  - **A failed switch can look fine on the next deploy.** If a unit fails to start, `/run/current-system` already points to the new system, so the next deploy says "unchanged" and succeeds.
  - **A dropped SSH connection can interrupt activation**, which runs directly in the SSH session.
- Built on `alchemy@2.0.0-beta.88`; provider APIs may change.

## Research: Clan

[Clan](https://clan.lol) ([docs](https://docs.clan.lol/), [code](https://git.clan.lol/clan/clan-core), MIT)
manages a fleet of NixOS machines and Macs from one flake. Compared at
`clan-core` `3938c268` (2026-12-29). No adapter is built yet.

| | Clan | alchemix |
|---|---|---|
| Describes | An inventory: machines, tags, and services with roles (`client` / `server`) | A typed TypeScript graph with outputs between resources |
| Secrets | Generators with dependencies, prompts and rotation; encrypted in the repo; decrypted to RAM | Alchemy values written to root-only files on disk |
| Ready-made services | About 30: VPNs, backups, monitoring, sshd, users… | 2 |
| New machine | Installs over SSH (nixos-anywhere), disk templates | Existing machines only |
| Reaching a machine | Tries several routes: direct, VPN, iroh, Tor | One SSH address |
| Plan, drift, destroy | No equivalent found | Yes |
| Copied systems | `--no-check-sigs`; host key asked on first use | Signed closures, pinned host key |
| Homes | Through home-manager's NixOS module | Also deployed on their own, as the user |

**Tested by evaluation only (nothing built or deployed):**

- A Clan machine passed to `adopt` gives the same derivation as Clan's own
  flake. Extra `config` on top evaluates too.
- The same inventory written as plain TypeScript data (JSON into
  `clan-core.lib.clan`) also gives the same derivation.
- With Clan's `custom` secret store, secret paths can point into
  `/var/lib/alchemix/secrets`, and the generator graph reads out as JSON.
- Public vars (such as SSH public keys) are read during evaluation from
  `vars/` in the Clan directory, so they must exist before `plan`.
  The `sshd` service fails to evaluate without them.

**Gaps this showed in alchemix** (from reading the code, not reproduced):

- A rotated secret is written, but the system is unchanged, so nothing
  restarts the service using it. Clan has `restartUnits` (sops only).
- If a unit fails during a switch, `/run/current-system` already points to the
  new system. The next deploy says "unchanged" and succeeds.
- Activation runs directly in the SSH session. Clan uses `systemd-run`, so it
  survives a dropped connection, and registers the boot entry first.

**Next steps, in order:**

1. Fix the three gaps (also listed in [Not proven / limits](#not-proven--limits)), each with a VM test.
2. Prototype `Clan.Inventory`: typed inventory in, one `Nix.Machine` per
   machine out. Alchemy keeps plan, drift, signing and deploys.
3. Decide who owns Clan's vars. Simplest first: `clan vars generate` before
   the plan, and upload its secrets on deploy. Later: generators as Alchemy
   resources.
4. Then look at installs, fallback routes to a machine (VPN, iroh, Tor), and
   roles and tags for our own services.
