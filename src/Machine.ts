import * as path from "node:path";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import type { PackageName } from "../generated/packages.ts";
import {
  type DarwinOptions,
  type FlakeConfiguration,
  type FlakeInput,
  type FlakeModule,
  type HomeOptions,
  type NixApply,
  type NixExpr,
  type NixosOptions,
  type Package,
  pkg,
} from "./nix.ts";
import {
  evaluate,
  inlineModules,
  type Module,
  modulesOf,
  type NixModuleBinding,
  nixImport,
  nixPath,
  nixString,
  realise,
  short,
  writeSecrets,
} from "./modules.ts";
import {
  copyClosure,
  exec,
  isDarwin,
  localSystem,
  ROOT,
  type SshTarget,
  type System,
  type Target,
} from "./target.ts";

export interface MachineProps {
  /**
   * The machine's own configuration (hardware, users, SSH…), as a path to a
   * NixOS or nix-darwin module. Every deploy builds `configuration +
   * contributed modules`, and destroying returns the machine to it.
   */
  configuration?: string;
  /**
   * A configuration a flake already defines (`flakeConfiguration(...)`),
   * deployed as it is; `config`, `packages`, `imports` and bound services are
   * added on top with `extendModules`. Replaces `configuration`.
   */
  adopt?: FlakeConfiguration<"nixos" | "darwin">;
  /**
   * The machine's platform. A `*-darwin` system is a Mac managed by
   * nix-darwin; anything else runs NixOS.
   * @default the platform Alchemy runs on
   */
  system?: System;
  /**
   * How Alchemy reaches the machine. Omit it to deploy to the machine Alchemy
   * runs on (activation then goes through `sudo -n`).
   */
  ssh?: SshTarget;
  /**
   * Address other machines use to reach services on this one.
   * @default ssh.host, or "127.0.0.1" for the local machine
   */
  address?: string;
  /**
   * nixpkgs to build with: a Nix file evaluating to a nixpkgs source tree.
   * @default nix/nixpkgs.nix
   */
  nixpkgs?: string | FlakeInput;
  /**
   * Modules: typed ones written in TypeScript (`module.nixos(…)`), and
   * modules flakes export, imported as they are (`flakeModules.niri.nixos.niri`).
   */
  imports?: Array<FlakeModule<"nixos"> | NixApply>;
  /**
   * home-manager users built into the system (`home-manager.users.<name>`),
   * as a NixOS configuration does with the home-manager NixOS module (which
   * must be imported). For a home deployed on its own, use `Nix.Home`.
   */
  homes?: Record<string, { imports?: Array<FlakeModule<"homeManager"> | NixApply>; config?: HomeOptions }>;
  /**
   * Nix secret signing key (`nix key generate-secret`), required with `ssh`.
   * Every closure is signed with it before it is copied, and the machine only
   * accepts paths signed by a key it trusts (`nix.settings.trusted-public-keys`).
   */
  signingKey?: string;
  /**
   * System config written in TypeScript. Use {@link NixOS} or {@link Darwin}
   * to have it typed against NixOS's or nix-darwin's own options.
   */
  config?: NixosOptions | DarwinOptions;
  /** Packages for `environment.systemPackages`: nixpkgs names or package refs. */
  packages?: Array<PackageName | Package>;
}

export interface MachineAttributes {
  /** Store path of the active system, as read from the machine. */
  toplevel: string;
  /**
   * Derivation of the system Alchemy last deployed. Plans compare it with a
   * fresh evaluation, so any change that alters the build (base
   * configuration, nixpkgs, a module file) plans an update.
   */
  drvPath: string;
  address: string;
  system: System;
  /** Ids of the services whose modules are part of `toplevel`. */
  modules: string[];
}

/**
 * A NixOS or nix-darwin host. It is adopted, not created: deploying makes it
 * run its base configuration plus every module service resources bound to
 * it, in one atomic activation. Destroying returns it to the base
 * configuration.
 */
export interface Machine extends Resource<
  "Nix.Machine",
  MachineProps,
  MachineAttributes,
  NixModuleBinding<"nixos" | "darwin">
> {}

export const Machine = Resource<Machine>("Nix.Machine");

const SECRETS_DIR = "/var/lib/alchemix/secrets";

const systemOf = (props: MachineProps): System =>
  props.system ?? (props.adopt?.__configKind === "darwin" ? "aarch64-darwin" : props.adopt ? "x86_64-linux" : localSystem());

/** The store path of the system the machine runs right now ("" if none). */
export const currentSystem = (t: Target) =>
  exec(t, "readlink /run/current-system || true").pipe(Effect.map((s) => s.trim()));

const ownModules = (props: MachineProps) => {
  const homes =
    props.homes &&
    Object.fromEntries(
      Object.entries(props.homes).map(([user, h]) => [user, { imports: h.imports ?? [], ...h.config }]),
    );
  const config = homes
    ? { ...props.config, "home-manager": { ...(props.config as Record<string, unknown> | undefined)?.["home-manager"] as object, users: homes } }
    : props.config;
  return inlineModules(
    config,
    props.packages?.map((p) => (typeof p === "string" ? pkg(p) : p)),
    ["environment", "systemPackages"],
    props.imports,
  );
};

const evaluateMachine = (dir: string, props: MachineProps, bound: Module[]) => {
  const system = systemOf(props);
  const modules = [...ownModules(props), ...bound];
  if (props.adopt) {
    return evaluate(
      dir,
      "adopt.nix",
      { configuration: `(${props.adopt.__nix})`, kind: nixString(props.adopt.__configKind) },
      modules,
      SECRETS_DIR,
    );
  }
  return evaluate(
    dir,
    isDarwin(system) ? "darwin.nix" : "nixos.nix",
    {
      configuration: props.configuration && nixPath(props.configuration),
      system: nixString(system),
      nixpkgs:
        props.nixpkgs === undefined
          ? undefined
          : typeof props.nixpkgs === "string"
            ? nixImport(props.nixpkgs)
            : `(${(props.nixpkgs as NixExpr).__nix})`,
    },
    modules,
    SECRETS_DIR,
  );
};

/**
 * Sets the system profile and activates, as `nixos-rebuild switch` and
 * `darwin-rebuild switch` do.
 */
const activate = (t: Target, system: System, toplevel: string) =>
  exec(
    t,
    `nix-env -p /nix/var/nix/profiles/system --set ${toplevel} && ${
      isDarwin(system) ? `${toplevel}/activate` : `${toplevel}/bin/switch-to-configuration switch`
    }`,
    { root: true },
  );

/** Deploys `modules` on top of the base configuration, unless already active. */
const converge = (
  id: string,
  props: MachineProps,
  modules: Module[],
  note: (message: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const drvPath = yield* evaluateMachine(path.join(ROOT, ".alchemix", "build", id), props, modules);
    const toplevel = yield* realise(drvPath);
    yield* writeSecrets(props.ssh, SECRETS_DIR, [...ownModules(props), ...modules], { root: true });
    const current = yield* currentSystem(props.ssh);
    if (current === toplevel) {
      yield* note(`unchanged: ${short(toplevel)} is already active, nothing to switch`);
    } else {
      yield* note(`switching ${short(current)} -> ${short(toplevel)}`);
      yield* copyClosure(props.ssh, props.signingKey, toplevel);
      yield* activate(props.ssh, systemOf(props), toplevel);
    }
    return { drvPath, toplevel };
  });

const addressOf = (props: MachineProps) => props.address ?? props.ssh?.host ?? "127.0.0.1";

type MachineOptions<C> = Omit<MachineProps, "config" | "system"> & { config?: C };

/** A NixOS machine whose `config` is typed against NixOS's options. */
export const NixOS = (
  id: string,
  props: MachineOptions<NixosOptions> & { system?: "x86_64-linux" | "aarch64-linux" },
) => Machine(id, { ...props, system: props.system ?? "x86_64-linux" });

/** A Mac whose `config` is typed against nix-darwin's options. */
export const Darwin = (
  id: string,
  props: MachineOptions<DarwinOptions> & { system?: "aarch64-darwin" | "x86_64-darwin" },
) => Machine(id, { ...props, system: props.system ?? "aarch64-darwin" });

/**
 * The derivation a machine's props evaluate to, without building or
 * deploying anything (what `diff` compares). Lets a test check that a
 * TypeScript description builds exactly an existing system.
 */
export const machineDrvPath = (id: string, props: MachineProps) =>
  evaluateMachine(path.join(ROOT, ".alchemix", "plan", id), props, []);

export const MachineProvider = () =>
  Provider.succeed(Machine, {
    reconcile: Effect.fn(function* ({ id, news, bindings, session }) {
      const modules = modulesOf(bindings);
      const { drvPath, toplevel } = yield* converge(id, news, modules, (m) => session.note(m));
      return {
        toplevel,
        drvPath,
        address: addressOf(news),
        system: systemOf(news),
        modules: modules.map((m) => m.sid),
      };
    }),
    // Re-evaluates the system and compares derivations, so a change Alchemy
    // can't see in props (the base configuration file, nixpkgs) still plans
    // an update. Unresolved inputs mean an upstream changes anyway.
    diff: Effect.fn(function* ({ id, news, newBindings, output }) {
      if (output === undefined || !isResolved(news) || !isResolved(newBindings)) return;
      const drvPath = yield* evaluateMachine(
        path.join(ROOT, ".alchemix", "plan", id),
        news,
        modulesOf(newBindings),
      );
      if (drvPath === output.drvPath) return;
      // Machines and homes that only consume this one's address need not redeploy.
      const stables = addressOf(news) === output.address ? ["address", "system"] : [];
      return { action: "update", stables } as const;
    }),
    // The machine is the source of truth: report what it actually runs, so a
    // rollback done on the machine shows up as drift.
    read: Effect.fn(function* ({ olds, output }) {
      if (output === undefined) return undefined;
      const toplevel = yield* currentSystem(olds.ssh);
      return { ...output, toplevel };
    }),
    delete: Effect.fn(function* ({ id, olds, session }) {
      // Back to the base configuration alone: the machine's own config,
      // packages, modules and homes go with it, like bound services.
      const base = { ...olds, config: undefined, packages: undefined, imports: undefined, homes: undefined };
      yield* converge(id, base, [], (m) => session.note(m));
    }),
  });
