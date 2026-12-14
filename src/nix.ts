/**
 * Nix values written in TypeScript: package references, raw expressions and
 * the module-system helpers (mkForce, mkOrder…), plus the renderer that
 * turns a typed config object into a Nix module.
 *
 * Everything here is plain JSON-able data (`{ __nix: "pkgs.eza" }`), so it
 * travels through Alchemy props, state and diffs like any other value.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Output } from "alchemy/Output";
import * as Redacted from "effect/Redacted";
import type { FlakeConfigurations, FlakeModules, FlakeName, Flakes } from "../generated/flakes.ts";
import type { PackageName, Pkgs } from "../generated/packages.ts";

/** A Nix expression, rendered verbatim (in parentheses). */
export interface NixExpr {
  readonly __nix: string;
  /**
   * Names the expression refers to, bound once at the top of the rendered
   * module (`let <name> = <expr>; in`), e.g. a flake-parts scope shared by
   * many features.
   */
  readonly __bind?: Readonly<Record<string, string>>;
}
/** A function applied to rendered arguments: `lib.mkForce <v>`. */
export interface NixApply {
  readonly __nixApply: string;
  readonly args: ReadonlyArray<unknown>;
}
/** A derivation: a nixpkgs package, a flake's package, or `raw("…")`. */
export interface Package extends NixExpr {
  readonly __package?: true;
}
/** A package set (`python3Packages`…): pick members with {@link member}. */
export interface PackageSet extends NixExpr {
  /** Type-only brand (absent at runtime), so a set is never taken for a package. */
  readonly __set: true;
}

export type Str = string | Redacted.Redacted<string>;
/** What an option accepts: its own type, a Nix expression, or an Alchemy Output. */
export type In<T> = T | NixExpr | NixApply | Output<T>;

export const raw = (code: string): NixExpr => ({ __nix: code });
const apply = (fn: string, ...args: unknown[]): NixApply => ({ __nixApply: fn, args });

export const mkForce = <T>(v: T) => apply("lib.mkForce", v);
export const mkDefault = <T>(v: T) => apply("lib.mkDefault", v);
export const mkBefore = <T>(v: T) => apply("lib.mkBefore", v);
export const mkAfter = <T>(v: T) => apply("lib.mkAfter", v);
export const mkOrder = <T>(priority: number, v: T) => apply("lib.mkOrder", priority, v);
export const mkMerge = (vs: ReadonlyArray<unknown>) => apply("lib.mkMerge", vs);
export const mkIf = <T>(cond: unknown, v: T) => apply("lib.mkIf", cond, v);
export const mkOverride = <T>(priority: number, v: T) => apply("lib.mkOverride", priority, v);

const DYN = "\u0000nix:";
/** An attribute name computed in Nix: `{ [dyn("username")]: { … } }` renders `${username} = …`. */
export const dyn = (expr: string) => `${DYN}${expr}`;
/** `lib.getExe pkg`: the path of a package's main program, as a string. */
export const getExe = (pkg: Package): NixApply => apply("lib.getExe", pkg);
/** `"…${getExe(pkgs.x)}…"`: a string with Nix values interpolated. */
export const nix = (strings: TemplateStringsArray, ...values: unknown[]): NixApply =>
  apply("__interpolate", strings.slice(), ...values);

const ident = (k: string) => /^[A-Za-z_][A-Za-z0-9_'-]*$/.test(k);
const attrPath = (base: string, name: string) => (ident(name) ? `${base}.${name}` : `${base}.${JSON.stringify(name)}`);

/**
 * Every nixpkgs package, typed: `pkgs.<completion>` lists all 25k of them.
 * At runtime each property is just `{ __nix: "pkgs.<name>" }`.
 */
export const pkgs: Pkgs = new Proxy({} as Pkgs, {
  get: (_, name) => (typeof name === "string" ? Object.freeze({ __nix: attrPath("pkgs", name) }) : undefined),
});

/** A package by name: `pkg("eza")`. The name is one of nixpkgs' (typed). */
export const pkg = (name: PackageName): Package => ({ __nix: attrPath("pkgs", name) });

/** A member of a package set: `member(pkgs.python3Packages, "requests")`. */
export const member = (set: PackageSet, name: string): Package => ({ __nix: attrPath(set.__nix, name) });

const lockFile = path.resolve(import.meta.dirname, "..", "generated", "flakes.lock.json");
type LockEntry = { url?: string; follows?: string; packages: string[]; nixos: string[]; homeManager: string[] };
const lock: Record<string, LockEntry> = fs.existsSync(lockFile)
  ? JSON.parse(fs.readFileSync(lockFile, "utf8"))
  : {};

/** Nix expression for a locked flake; `follows` inputs come from their parent's lock. */
const flakeRoot = (name: string): string => {
  const e = lock[name];
  if (!e) throw new Error(`unknown flake input "${name}": add it to gen/flakes.json and run pnpm gen flakes`);
  if (e.follows) {
    const [parent, ...path] = e.follows.split("/");
    return `(${flakeRoot(parent!)}).inputs.${path.join(".inputs.")}`;
  }
  return `(builtins.getFlake ${JSON.stringify(e.url)})`;
};

/** A module a flake exports, for one module class. */
export interface FlakeModule<C extends "nixos" | "homeManager"> extends NixExpr {
  readonly __moduleClass?: C;
}
/** A flake input itself (e.g. a nixpkgs to evaluate machines with). */
export interface FlakeInput extends NixExpr {
  readonly __flake: true;
}

/**
 * Packages of the flakes listed in gen/flakes.json, locked to the revision in
 * generated/flakes.lock.json: `flakes.zerofetch.default`.
 */
export const flakes: Flakes = Object.fromEntries(
  Object.entries(lock).map(([name, { packages }]) => [
    name,
    Object.fromEntries(
      packages.map((p) => [
        p,
        { __nix: `${flakeRoot(name)}.packages.\${pkgs.stdenv.hostPlatform.system}.${ident(p) ? p : JSON.stringify(p)}` },
      ]),
    ),
  ]),
) as unknown as Flakes;

/**
 * Modules the flakes export: `flakeModules.nixfiles.nixos.terminal`,
 * `flakeModules["nix-index-database"].homeManager["nix-index"]`. Looks in
 * `nixosModules` / `homeModules` / `homeManagerModules` and flake-parts'
 * `modules.<class>`.
 */
export const flakeModules: FlakeModules = Object.fromEntries(
  Object.entries(lock).map(([name, entry]) => {
    // Plain objects (not proxies): `"terminal" in flakeModules.nixfiles.nixos` works.
    const pick = (cls: "nixos" | "homeManager", attrs: string[]) =>
      Object.fromEntries(
        [...new Set(entry[cls])].map((m) => [
          m,
          Object.freeze({
            __nix: `let f = ${flakeRoot(name)}; in ${attrs
              .map((a) => `f.${a}.${JSON.stringify(m)} or `)
              .join("")}(throw "flake ${name} has no ${cls} module ${m}")`,
          }),
        ]),
      );
    return [
      name,
      {
        nixos: pick("nixos", ["nixosModules", "modules.nixos"]),
        homeManager: pick("homeManager", ["homeModules", "homeManagerModules", "modules.homeManager"]),
      },
    ];
  }),
) as unknown as FlakeModules;

export type ConfigurationKind = "nixos" | "darwin" | "home";
/** A whole configuration a flake defines, to adopt as a Nix.Machine / Nix.Home. */
export interface FlakeConfiguration<K extends ConfigurationKind = ConfigurationKind> extends NixExpr {
  readonly __configKind: K;
}

const configAttr = { nixos: "nixosConfigurations", darwin: "darwinConfigurations", home: "homeConfigurations" } as const;

/**
 * `flakeConfiguration("vincent", "darwin", "vincent-macbook-pro")`: the flake's
 * `darwinConfigurations."vincent-macbook-pro"`, at its locked revision. Names
 * are typed from what the flake defines.
 */
export const flakeConfiguration = <
  F extends keyof FlakeConfigurations,
  K extends ConfigurationKind,
>(
  flake: F,
  kind: K,
  name: Extract<keyof FlakeConfigurations[F][K], string>,
): FlakeConfiguration<K> => ({
  __nix: `${flakeRoot(flake)}.${configAttr[kind]}.${JSON.stringify(name)}`,
  __configKind: kind,
});

/** A flake input itself: `flakeInput("nixfiles-nixpkgs")`. */
export const flakeInput = (name: FlakeName): FlakeInput => ({ __nix: flakeRoot(name), __flake: true });

export const isNixExpr = (v: unknown): v is NixExpr =>
  typeof v === "object" && v !== null && typeof (v as NixExpr).__nix === "string";
const isNixApply = (v: unknown): v is NixApply =>
  typeof v === "object" && v !== null && typeof (v as NixApply).__nixApply === "string";

const str = (s: string) =>
  `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$\{/g, "\\${").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;

let binds: Map<string, string> | undefined;

/** Renders a value (already free of secrets and Outputs) as a Nix expression. */
export const render = (v: unknown, indent = ""): string => {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v).includes(".") ? String(v) : `${v}.0`;
  if (typeof v === "string") return str(v);
  if (Redacted.isRedacted(v)) throw new Error("secrets must be split out before rendering");
  if (isNixExpr(v)) {
    if (v.__bind) for (const [k, x] of Object.entries(v.__bind)) binds?.set(k, x);
    return `(${v.__nix})`;
  }
  if (isNixApply(v)) {
    if (v.__nixApply === "__interpolate") {
      const [parts, ...vals] = v.args as [string[], ...unknown[]];
      const body = parts
        .map((p, i) => str(p).slice(1, -1) + (i < vals.length ? `\${${render(vals[i], indent)}}` : ""))
        .join("");
      return `"${body}"`;
    }
    return `(${v.__nixApply} ${v.args.map((a) => render(a, indent)).join(" ")})`;
  }
  const inner = `${indent}  `;
  if (Array.isArray(v)) return v.length === 0 ? "[ ]" : `[\n${v.map((x) => `${inner}${render(x, inner)}`).join("\n")}\n${indent}]`;
  if (typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    if (entries.length === 0) return "{ }";
    const name = (k: string) => (k.startsWith(DYN) ? `\${${k.slice(DYN.length)}}` : ident(k) ? k : str(k));
    return `{\n${entries.map(([k, x]) => `${inner}${name(k)} = ${render(x, inner)};`).join("\n")}\n${indent}}`;
  }
  throw new Error(`cannot render ${typeof v} as Nix`);
};

/** A NixOS / nix-darwin / home-manager module setting `config`. */
export const renderModule = (config: unknown, imports: ReadonlyArray<unknown> = []) => {
  binds = new Map();
  try {
    const body = `{\n  imports = ${render(imports, "  ")};\n  config = ${render(config, "  ")};\n}`;
    const lets = [...binds].map(([k, x]) => `  ${k} = ${x};\n`).join("");
    return `# Generated by alchemix from a TypeScript config.\n${lets ? `let\n${lets}in\n` : ""}{ config, lib, pkgs, ... }:\n${body}\n`;
  } finally {
    binds = undefined;
  }
};

/** Renders standalone Nix for a value, with its bindings (`let … in <value>`). */
export const renderExpr = (v: unknown) => {
  binds = new Map();
  try {
    const body = render(v);
    const lets = [...binds].map(([k, x]) => `  ${k} = ${x};\n`).join("");
    return lets ? `let\n${lets}in\n${body}\n` : `${body}\n`;
  } finally {
    binds = undefined;
  }
};

// ------------------------------------------------------------- derivations
// Custom packages written in TypeScript (attribute names after typenix's
// `DerivationAttrs`), rendered to `pkgs.stdenv.mkDerivation` and friends.

/** Attributes of `stdenv.mkDerivation`; unknown ones pass through. */
export interface DerivationAttrs {
  pname: string;
  version: string;
  /** A source: `pkgs.fetchFromGitHub`-style expression, `textFile(...)`, or `raw(...)`. */
  src?: NixExpr | NixApply;
  nativeBuildInputs?: Package[];
  buildInputs?: Package[];
  propagatedBuildInputs?: Package[];
  dontUnpack?: boolean;
  dontConfigure?: boolean;
  dontBuild?: boolean;
  doCheck?: boolean;
  strictDeps?: boolean;
  configureFlags?: string[];
  makeFlags?: string[];
  unpackPhase?: string | NixApply;
  configurePhase?: string | NixApply;
  buildPhase?: string | NixApply;
  checkPhase?: string | NixApply;
  installPhase?: string | NixApply;
  postInstall?: string | NixApply;
  env?: { [name: string]: string };
  meta?: {
    description?: string;
    homepage?: string;
    mainProgram?: string;
    platforms?: NixExpr;
    license?: NixExpr;
  };
}

/** `pkgs.stdenv.mkDerivation { … }`: a package built from TypeScript. */
export const mkDerivation = (attrs: DerivationAttrs): Package => ({
  __nix: `pkgs.stdenv.mkDerivation ${render(attrs)}`,
});

/** `pkgs.writeShellApplication`: a checked shell script with its runtime inputs on PATH. */
export const writeShellApplication = (attrs: {
  name: string;
  text: string | NixApply;
  runtimeInputs?: Package[];
}): Package => ({ __nix: `pkgs.writeShellApplication ${render(attrs)}` });

/** `pkgs.writeText name text`: a file in the store, usable as a `src`. */
export const textFile = (name: string, text: string): NixExpr => ({
  __nix: `pkgs.writeText ${render(name)} ${render(text)}`,
});

// ------------------------------------------------------------- modules in TypeScript

/** `builtins.toJSON v`: Nix's JSON (sorted keys), e.g. for a config file's text. */
export const toJSON = (v: unknown): NixApply => apply("builtins.toJSON", v);

/** `pkg.override { … }`: a package with different build arguments. */
export const override = (pkg: Package, args: Record<string, unknown>): Package => ({
  __nix: `(${pkg.__nix}).override ${render(args)}`,
});

/**
 * Shaped like a flake-parts module (`{ _class; _file; imports = [ { imports = [ { _file; imports = [ m ]; } ]; } ]; }`):
 * the extra level decides where the module's definitions land in the merge
 * order, so a feature moved from flake-parts to TypeScript merges its lists
 * (home.packages…) in the same order, and `_class` makes Nix check the class.
 */
const inlineModule = (cls: "nixos" | "homeManager", name: string, config: unknown) => ({
  // Same nesting as flake-parts' `flake.modules.<class>.<name>` (the body is
  // three imports deep): the module system walks imports breadth-first.
  __nix: `{ _class = ${render(cls)}; _file = ${render(`alchemix#${cls}.${name}`)}; imports = [ { imports = [ { _file = ${render(`alchemix#${cls}.${name}.body`)}; imports = [ ({ config, lib, pkgs, ... }: { config = ${render(config)}; }) ]; } ]; } ]; }`,
});

/**
 * A NixOS module written in TypeScript, usable wherever a flake's module is
 * (`imports`), at the same position. Typed against NixOS's options.
 */
export const nixosModule = (name: string, config: import("../generated/nixos.ts").NixosConfig): FlakeModule<"nixos"> =>
  inlineModule("nixos", name, config);

/** A home-manager module written in TypeScript (see {@link nixosModule}). */
export const homeModule = (name: string, config: import("../generated/home.ts").HomeConfig): FlakeModule<"homeManager"> =>
  inlineModule("homeManager", name, config);

// ------------------------------------------------------------- imported features
// What `pnpm import` generates: each `flake.modules.<class>.<name>` of a
// flake-parts flake, as TypeScript. A feature is shaped exactly like
// flake-parts makes it (module system order depends on that nesting), and
// each definition keeps its file's scope: the file's own arguments (inputs,
// flake-parts config…) and `let` bindings, then the module's own arguments.

/** A flake-parts flake whose module scope features refer to. */
export interface FlakePartsScope {
  readonly flake: FlakeName;
  /** Name the scope is bound to in rendered modules. */
  readonly name: string;
  readonly expr: string;
}

export const flakePartsScope = (flake: FlakeName): FlakePartsScope => {
  const e = lock[flake];
  if (!e?.url) throw new Error(`flake-parts scope needs a locked flake, not ${flake}`);
  const name = `__fp_${flake.replace(/[^A-Za-z0-9_]/g, "_")}`;
  const file = path.resolve(import.meta.dirname, "..", "import", "flake-parts.nix");
  return { flake, name, expr: `(import ${JSON.stringify(file)} { url = ${JSON.stringify(e.url)}; }).args` };
};

/** `let` bindings: [name, value] pairs, or verbatim Nix when they can't be split. */
type Lets = ReadonlyArray<readonly [string, unknown]> | string;

/** One definition of a feature, from one file. */
export interface FeatureDef<Body = unknown> {
  /** The file it comes from, relative to the flake. */
  file: string;
  /** The file's own function: `{ config, inputs, ... }` and its `let`s. */
  outer?: { formals: string; let?: Lets };
  /** The module's arguments (`{ config, lib, pkgs, ... }`), when it is a function. */
  formals?: string;
  let?: Lets;
  /** What the module returns: usually its config, typed. */
  body: Body;
}

export const def = <Body>(d: FeatureDef<Body>) => d;

const renderLets = (lets: Lets | undefined) =>
  typeof lets === "string"
    ? `let ${lets} in `
    : lets?.length
      ? `let ${lets.map(([k, v]) => `${k} = ${render(v)};`).join(" ")} in `
      : "";

/** The Nix value of one definition (the module flake-parts receives). */
export const renderDef = (scope: FlakePartsScope, d: FeatureDef): NixExpr => {
  const mod = `${d.formals ? `${d.formals}: ` : ""}${renderLets(d.let)}${render(d.body)}`;
  const value = d.outer ? `((${d.outer.formals}: ${renderLets(d.outer.let)}${mod}) ${scope.name})` : `(${mod})`;
  return { __nix: value, __bind: { [scope.name]: scope.expr } };
};

/**
 * A feature (`flake.modules.<cls>.<name>`) from its definitions, nested like
 * flake-parts' deferredModule: `{ _class; _file; imports = [ { imports =
 * [ { _file; imports = [ def ]; } … ]; } ]; }`.
 */
export const feature = <C extends "nixos" | "homeManager" | "darwin">(
  scope: FlakePartsScope,
  cls: C,
  name: string,
  defs: ReadonlyArray<FeatureDef>,
): FlakeModule<C extends "darwin" ? never : C> & { readonly defs: ReadonlyArray<FeatureDef> } => {
  const via = `flake.modules.${cls}.${name}`;
  const inner = defs
    .map((d) => `{ _file = ${str(`${d.file}, via option ${via}`)}; imports = [ ${renderDef(scope, d).__nix} ]; }`)
    .join(" ");
  return {
    __nix: `{ _class = ${str(cls)}; _file = ${str(`alchemix#modules.${cls}.${name}`)}; imports = [ { imports = [ ${inner} ]; } ]; }`,
    __bind: { [scope.name]: scope.expr },
    defs,
  } as never;
};
