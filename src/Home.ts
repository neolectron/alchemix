import * as os from "node:os";
import * as path from "node:path";
import { isResolved } from "alchemy/Diff";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { NixError } from "./exec.ts";
import type { PackageName } from "../generated/packages.ts";
import type { Machine } from "./Machine.ts";
import { type FlakeConfiguration, type FlakeModule, type HomeOptions as HomeOptionTypes, type NixApply, type Package, pkg } from "./nix.ts";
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
  describe,
  exec,
  isDarwin,
  localSystem,
  ROOT,
  type SshTarget,
  type System,
  type Target,
} from "./target.ts";

export interface HomeProps {
  /** The user whose home this is. Deploys run as this user, never as root. */
  user: string;
  system: System;
  /** How Alchemy reaches the user; `undefined` deploys on this machine. */
  ssh?: SshTarget;
  /** @default /home/<user>, or /Users/<user> on a Mac */
  homeDirectory?: string;
  /** Base home-manager module, kept when the home is destroyed. */
  configuration?: string;
  /** @default nix/nixpkgs.nix */
  nixpkgs?: string;
  /** Required with `ssh`; see {@link MachineProps.signingKey}. */
  signingKey?: string;
  /** Orders the home after its machine, which creates the user. */
  after?: string;
  /** home-manager config written in TypeScript, typed from home-manager's own options. */
  config?: HomeOptionTypes;
  /** Typed modules (`module.homeManager(…)`) and modules flakes export. */
  imports?: Array<FlakeModule<"homeManager"> | NixApply>;
  /** A flake's `homeConfigurations.X`, deployed as it is (see MachineProps.adopt). */
  adopt?: FlakeConfiguration<"home">;
  /** Packages for `home.packages`: nixpkgs names or package refs. */
  packages?: Array<PackageName | Package>;
}

export interface HomeAttributes {
  /** Store path of the active home-manager generation, as read from the target. */
  generation: string;
  /** Derivation of the generation Alchemy last deployed. */
  drvPath: string;
  user: string;
  homeDirectory: string;
  /** Ids of the services whose modules are part of `generation`. */
  modules: string[];
}

/**
 * One user's home-manager configuration on one machine (NixOS, a Mac, or
 * any Linux with Nix), deployed standalone as that user: build, copy, run
 * the generation's `activate`. Services bind home-manager modules to it.
 */
export interface Home extends Resource<
  "Nix.Home",
  HomeProps,
  HomeAttributes,
  NixModuleBinding<"homeManager">
> {}

export const HomeResource = Resource<Home>("Nix.Home");

type HomeOptions = {
  user: string;
  homeDirectory?: string;
  configuration?: string;
  /** home-manager config written in TypeScript: `programs.tmux.enable`, … all typed. */
  config?: HomeOptionTypes;
  /** Typed modules (`module.homeManager(…)`) and modules flakes export. */
  imports?: Array<FlakeModule<"homeManager"> | NixApply>;
  /** Packages for `home.packages`: `"eza"` (any nixpkgs name) or `pkgs.eza` / `flakes.x.default`. */
  packages?: Array<PackageName | Package>;
  /** A flake's `homeConfigurations.X`, deployed as it is. */
  adopt?: FlakeConfiguration<"home">;
} & (
  | {
      /** The machine the user lives on: its SSH access, system and signing key are reused. */
      on: Machine;
    }
  | {
      /** A machine Alchemy does not manage, e.g. a laptop running only Nix. */
      ssh?: Omit<SshTarget, "user">;
      system?: System;
      signingKey?: string;
      nixpkgs?: string;
    }
);

/**
 * A home-manager home for `user`, either on a `Nix.Machine` (`on`) or on any
 * machine with Nix (`ssh`, or this machine when omitted).
 */
export const Home = (id: string, options: HomeOptions) => {
  const { user, homeDirectory, configuration, config, adopt, imports } = options;
  const packages = options.packages?.map((p) => (typeof p === "string" ? pkg(p) : p));
  if ("on" in options) {
    const machine = options.on.Props;
    return HomeResource(id, {
      user,
      homeDirectory,
      configuration,
      config,
      adopt,
      imports,
      packages,
      system: machine.system ?? localSystem(),
      ssh: machine.ssh && { ...machine.ssh, user },
      signingKey: machine.signingKey,
      // A flake nixpkgs (lib.nixosSystem) only applies to the machine; homes use the pin.
      nixpkgs: typeof machine.nixpkgs === "string" ? machine.nixpkgs : undefined,
      after: Output.interpolate`${options.on.address}`,
    });
  }
  return HomeResource(id, {
    user,
    homeDirectory,
    configuration,
    config,
    adopt,
    imports,
    packages,
    system: options.system ?? localSystem(),
    ssh: options.ssh && { ...options.ssh, user },
    signingKey: options.signingKey,
    nixpkgs: options.nixpkgs,
  });
};

const homeDirectoryOf = (props: HomeProps) =>
  props.homeDirectory ??
  (props.user === "root"
    ? isDarwin(props.system)
      ? "/var/root"
      : "/root"
    : `${isDarwin(props.system) ? "/Users" : "/home"}/${props.user}`);

const secretsDir = (props: HomeProps) => `${homeDirectoryOf(props)}/.local/state/alchemix/secrets`;
const profile = (props: HomeProps) => `${homeDirectoryOf(props)}/.local/state/nix/profiles/home-manager`;

/** The generation the home runs right now ("" if none). */
const currentGeneration = (t: Target, props: HomeProps) =>
  exec(t, `readlink -f ${profile(props)} || true`).pipe(Effect.map((s) => s.trim()));

const evaluateHome = (dir: string, props: HomeProps, bound: Module[]) => {
  const modules = [...inlineModules(props.config, props.packages, ["home", "packages"], props.imports), ...bound];
  if (props.adopt) {
    return evaluate(dir, "adopt.nix", { configuration: `(${props.adopt.__nix})`, kind: nixString("home") }, modules, secretsDir(props));
  }
  return evaluate(
    dir,
    "home.nix",
    {
      configuration: props.configuration && nixPath(props.configuration),
      system: nixString(props.system),
      username: nixString(props.user),
      homeDirectory: nixString(homeDirectoryOf(props)),
      nixpkgs: props.nixpkgs && nixImport(props.nixpkgs),
    },
    modules,
    secretsDir(props),
  );
};

/** Local deploys run as the current user: it must be the home's user. */
const checkLocalUser = (props: HomeProps) =>
  props.ssh === undefined && os.userInfo().username !== props.user
    ? Effect.fail(
        new NixError({
          command: "activate",
          message: `Nix.Home for "${props.user}" without ssh must be deployed by that user, not "${os.userInfo().username}"`,
        }),
      )
    : Effect.void;

const converge = (
  id: string,
  props: HomeProps,
  modules: Module[],
  note: (message: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    yield* checkLocalUser(props);
    const drvPath = yield* evaluateHome(path.join(ROOT, ".alchemix", "build", id), props, modules);
    const generation = yield* realise(drvPath);
    yield* writeSecrets(props.ssh, secretsDir(props), [
      ...inlineModules(props.config, props.packages, ["home", "packages"], props.imports),
      ...modules,
    ]);
    const current = yield* currentGeneration(props.ssh, props);
    if (current === generation) {
      yield* note(`unchanged: ${short(generation)} is already active for ${props.user}`);
    } else {
      yield* note(`activating ${short(current)} -> ${short(generation)} for ${props.user} on ${describe(props.ssh)}`);
      yield* copyClosure(props.ssh, props.signingKey, generation);
      // home-manager puts its profile here when the directory exists.
      yield* exec(props.ssh, `mkdir -p ${path.dirname(profile(props))} && ${generation}/activate`);
    }
    return { drvPath, generation };
  });

/** The derivation a home's props evaluate to, without building anything. */
export const homeDrvPath = (id: string, props: HomeProps) =>
  evaluateHome(path.join(ROOT, ".alchemix", "plan", id), props, []);

export const HomeProvider = () =>
  Provider.succeed(HomeResource, {
    reconcile: Effect.fn(function* ({ id, news, bindings, session }) {
      const modules = modulesOf(bindings);
      const { drvPath, generation } = yield* converge(id, news, modules, (m) => session.note(m));
      return {
        generation,
        drvPath,
        user: news.user,
        homeDirectory: homeDirectoryOf(news),
        modules: modules.map((m) => m.sid),
      };
    }),
    diff: Effect.fn(function* ({ id, news, newBindings, output }) {
      if (output === undefined || !isResolved(news) || !isResolved(newBindings)) return;
      const drvPath = yield* evaluateHome(
        path.join(ROOT, ".alchemix", "plan", id),
        news,
        modulesOf(newBindings),
      );
      if (drvPath !== output.drvPath) return { action: "update" } as const;
    }),
    // A generation switched on the target (a rollback) shows up as drift.
    read: Effect.fn(function* ({ olds, output }) {
      if (output === undefined) return undefined;
      return { ...output, generation: yield* currentGeneration(olds.ssh, olds) };
    }),
    delete: Effect.fn(function* ({ id, olds, session }) {
      // Back to the base configuration alone (see Nix.Machine).
      const base = { ...olds, config: undefined, packages: undefined, imports: undefined };
      yield* converge(id, base, [], (m) => session.note(m));
    }),
  });
