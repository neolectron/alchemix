/**
 * Nix values written in TypeScript: package references, raw expressions and
 * the module-system helpers (mkForce, mkOrder…), plus the renderer that
 * turns a typed config object into a Nix module.
 *
 * Everything here is plain JSON-able data (`{ __nix: "pkgs.eza" }`), so it
 * travels through Alchemy props, state and diffs like any other value.
 */
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as path_ from "node:path";
import type { Output } from "alchemy/Output";
import * as Redacted from "effect/Redacted";
import type { FlakeConfigurations, FlakeModules, FlakeName, Flakes } from "../generated/flakes.ts";
import type { Darwin, Home, Nixos } from "../generated/options.ts";
import type { PackageName, Pkgs } from "../generated/packages.ts";

/**
 * A Nix expression, rendered verbatim (in parentheses). `T` (type only) is
 * what it evaluates to: `config.home.homeDirectory` is a `NixExpr<string>`;
 * an expression of unknown type (`raw`, a `v.x` variable) is `NixExpr<any>`.
 */
export interface NixExpr<T = any> {
  readonly __nix: string;
  readonly __type?: T;
  /**
   * Names the expression refers to, bound once at the top of the rendered
   * module (`let <name> = <expr>; in`), e.g. a flake-parts scope shared by
   * many features.
   */
  readonly __bind?: Readonly<Record<string, string>>;
}
/** A function applied to rendered arguments: `lib.mkForce <v>`. `T`: what it evaluates to. */
export interface NixApply<T = any> {
  readonly __nixApply: string;
  readonly args: ReadonlyArray<unknown>;
  readonly __type?: T;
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
export type In<T> = T | NixExpr<T> | NixApply<T> | Output<T>;

export const raw = (code: string): NixExpr => ({ __nix: code });
const apply = <T = any>(fn: string, ...args: unknown[]): NixApply<T> => ({ __nixApply: fn, args });

// Typed by where they go (`NoInfer`): `enable: mkDefault("yes")` is an error
// when `enable` is a boolean, object literals are checked for unknown
// options as if written directly, and `xdg: mkIf(c, { … })` is the type of
// `xdg` itself. (Their value is a Nix expression; the type is where it fits.)
export const mkForce = <T = any>(v: NoInfer<T>) => apply("lib.mkForce", v) as T;
export const mkDefault = <T = any>(v: NoInfer<T>) => apply("lib.mkDefault", v) as T;
export const mkBefore = <T = any>(v: NoInfer<T>) => apply("lib.mkBefore", v) as T;
export const mkAfter = <T = any>(v: NoInfer<T>) => apply("lib.mkAfter", v) as T;
export const mkOrder = <T = any>(priority: number, v: NoInfer<T>) => apply("lib.mkOrder", priority, v) as T;
export const mkMerge = <T = any>(vs: NoInfer<ReadonlyArray<T>> | NixApply) => apply("lib.mkMerge", vs) as T;
export const mkIf = <T = any>(cond: unknown, v: NoInfer<T>) => apply("lib.mkIf", cond, v) as T;
export const mkOverride = <T = any>(priority: number, v: NoInfer<T>) => apply("lib.mkOverride", priority, v) as T;

const DYN = "\u0000nix:";
/**
 * An attribute name computed in Nix: `{ [dyn(v.username)]: { … } }` renders
 * `${username} = …`. The value travels (as JSON) inside the key.
 */
export const dyn = (name: unknown) => `${DYN}${JSON.stringify(name)}`;
/** `lib.getExe pkg`: the path of a package's main program, as a string. */
export const getExe = (pkg: Package | NixApply): NixApply<string> => apply("lib.getExe", pkg);
/** `"…${getExe(pkgs.x)}…"`: a string with Nix values interpolated. */
export const nix = (strings: TemplateStringsArray, ...values: unknown[]): NixApply<string> =>
  apply("__interpolate", strings.slice(), ...values);

const KEYWORDS = new Set(["let", "in", "with", "rec", "inherit", "if", "then", "else", "assert", "or"]);
const ident = (k: string) => /^[A-Za-z_][A-Za-z0-9_'-]*$/.test(k) && !KEYWORDS.has(k);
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

const lockFile = path_.resolve(import.meta.dirname, "..", "generated", "flakes.lock.json");
type LockEntry = { url?: string; storePath?: string; follows?: string; packages: string[]; nixos: string[]; homeManager: string[] };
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

const attrName = (k: string, indent: string) =>
  k.startsWith(DYN) ? `\${${render(JSON.parse(k.slice(DYN.length)), indent)}}` : ident(k) ? k : str(k);
/** One `name = value;` of an attrset or `let` (`inherit name;` for {@link inherited}). */
const bind = (k: string, x: unknown, indent: string) =>
  isInherited(x) ? `inherit ${attrName(k, indent)};` : `${attrName(k, indent)} = ${render(x, indent)};`;

/** Renders a value (already free of secrets and Outputs) as a Nix expression. */
export const render = (v: unknown, indent = ""): string => {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") {
    const n = Number.isInteger(v) ? String(v) : String(v).includes(".") ? String(v) : `${v}.0`;
    return v < 0 ? `(${n})` : n;
  }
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
    const form = FORMS[v.__nixApply];
    if (form) return form(v.args, indent);
    return `(${v.__nixApply} ${v.args.map((a) => render(a, indent)).join(" ")})`;
  }
  const inner = `${indent}  `;
  if (Array.isArray(v)) return v.length === 0 ? "[ ]" : `[\n${v.map((x) => `${inner}${render(x, inner)}`).join("\n")}\n${indent}]`;
  if (typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    if (entries.length === 0) return "{ }";
    return `{\n${entries.map(([k, x]) => `${inner}${bind(k, x, inner)}`).join("\n")}\n${indent}}`;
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
export const toJSON = (v: unknown): NixApply<string> => apply("builtins.toJSON", v);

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

// ------------------------------------------------------------- the Nix language in TypeScript
// What `pnpm import` writes: every Nix construct has a TypeScript form, so a
// whole `.nix` file becomes TypeScript and renders back to the same Nix.
// Variables are `v.name` (a reference, resolved by Nix's own scoping, so the
// meaning is exactly the original's); functions, `let`, `with`, operators…
// are the helpers below. Everything stays JSON-able data.

const RESERVED = new Set(["__bind", "__nixApply", "__set", "__package", "__moduleClass", "__flake", "__configKind", "__inherited", "toJSON", "then"]);

/** A Nix variable or attribute path: `v.config.home.homeDirectory`. */
export type Ref = NixExpr & { readonly [key: string]: Ref };

const selPath = (base: string, k: string) => `${base}.${ident(k) ? k : str(k)}`;
const ref = (expr: string): Ref =>
  new Proxy({ __nix: expr } as Record<string, unknown>, {
    get: (t, p) =>
      typeof p === "symbol" ? undefined : Object.hasOwn(t, p) ? t[p] : RESERVED.has(p) ? undefined : ref(selPath(expr, p)),
  }) as Ref;

/** Variables in scope: `v.pkgs`, `v.config.networking.hostName`, `v["opencode-bin"]`. */
export const v: Ref = new Proxy({} as Ref, {
  get: (_, p) => (typeof p === "symbol" || RESERVED.has(p) ? undefined : ref(p)),
});

const form = <T = any>(name: string, ...args: unknown[]): NixApply<T> => ({ __nixApply: name, args });
const paren = (x: unknown, indent: string) => {
  const r = render(x, indent);
  return /^[({["]/.test(r) && !/^\{[\s\S]*\}\s*:/.test(r) ? r : `(${r})`;
};
const key = (k: unknown, indent: string) => (typeof k === "string" ? (ident(k) ? k : str(k)) : `\${${render(k, indent)}}`);

type Formals = string | { formals: ReadonlyArray<string | readonly [string, unknown]>; ellipsis?: boolean; at?: string };
type Binds = ReadonlyArray<readonly [string, unknown]>;

const FORMS: Record<string, (args: ReadonlyArray<unknown>, indent: string) => string> = {
  __call: ([f, ...xs], i) => `(${paren(f, i)} ${xs.map((x) => paren(x, i)).join(" ")})`,
  __lam: ([p, body], i) => {
    const ps = p as Formals;
    if (typeof ps === "string") return `(${ps}: ${render(body, i)})`;
    const fs = ps.formals.map((f) => (typeof f === "string" ? f : `${f[0]} ? ${render(f[1], i)}`));
    if (ps.ellipsis) fs.push("...");
    return `(${ps.at ? `${ps.at} @ ` : ""}{ ${fs.join(", ")} }: ${render(body, i)})`;
  },
  __let: ([bs, body], i) => `(let ${(bs as Binds).map(([k, x]) => bind(k, x, i)).join(" ")} in ${render(body, i)})`,
  __with: ([env, body], i) => `(with ${render(env, i)}; ${render(body, i)})`,
  __if: ([c, t, e], i) => `(if ${render(c, i)} then ${render(t, i)} else ${render(e, i)})`,
  __assert: ([c, b], i) => `(assert ${render(c, i)}; ${render(b, i)})`,
  __op: ([l, o, r], i) => `(${paren(l, i)} ${o} ${paren(r, i)})`,
  __not: ([e], i) => `(!${paren(e, i)})`,
  __neg: ([e], i) => `(-${paren(e, i)})`,
  __sel: ([e, ...ks], i) => `(${paren(e, i)}.${ks.map((k) => key(k, i)).join(".")})`,
  __selOr: ([e, ks, d], i) => `(${paren(e, i)}.${(ks as unknown[]).map((k) => key(k, i)).join(".")} or ${paren(d, i)})`,
  __has: ([e, ...ks], i) => `(${paren(e, i)} ? ${ks.map((k) => key(k, i)).join(".")})`,
  __rec: ([o], i) => `rec ${render(o, i)}`,
  __lit: ([t]) => t as string,
};

/** `f a b`: a function call. */
export const call = (f: unknown, ...args: unknown[]) => form("__call", f, ...args);
/** `x: body`, `{ a, b ? 1, ... } @ args: body`. The body refers to arguments as `v.a`. */
export const lam = (params: Formals, body: unknown) => form("__lam", params, body);
/** `let a = 1; inherit b; in body`. */
export const letIn = <T = any>(binds: Binds, body: NoInfer<T>) => form("__let", binds, body) as T;
/** `with env; body`. */
export const withScope = <T = any>(env: unknown, body: NoInfer<T>) => form("__with", env, body) as T;
/** `if c then t else e`. */
export const ifElse = <T = any>(c: unknown, t: NoInfer<T>, e: NoInfer<T>) => form("__if", c, t, e) as T;
/** `assert c; body`. */
export const assertThen = <T = any>(c: unknown, body: NoInfer<T>) => form("__assert", c, body) as T;
/** A binary operator: `op(a, "//", b)`, `op(xs, "++", ys)`, `op(a, "==", b)`. */
export const op = (l: unknown, o: "+" | "-" | "*" | "/" | "++" | "//" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "&&" | "||" | "->", r: unknown) =>
  form("__op", l, o, r);
export const not = (e: unknown) => form("__not", e);
export const neg = (e: unknown) => form("__neg", e);
/** `e.a.${k}`: attribute selection; a non-string key is computed. */
export const sel = (e: unknown, ...keys: unknown[]) => form("__sel", e, ...keys);
/** `e.a.b or d`. */
export const selOr = (e: unknown, keys: ReadonlyArray<unknown>, d: unknown) => form("__selOr", e, keys, d);
/** `e ? a.b`. */
export const has = (e: unknown, ...keys: unknown[]) => form("__has", e, ...keys);
/** `rec { … }`. */
export const rec = (attrs: Record<string, unknown>) => form("__rec", attrs);
/** A path literal (`./modules`, `../x.nix`, `/etc/hosts`): relative to the rendered file. */
export const path = (p: string) => {
  if (!/^(\.{0,2})(\/[A-Za-z0-9._+-]+)+$|^\.\/\.$|^\.\.?\/[A-Za-z0-9._+-]+(\/[A-Za-z0-9._+-]+)*$/.test(p)) throw new Error(`not a path literal: ${p}`);
  return form("__lit", p);
};
/** A float that is a whole number (`1.0`), which JavaScript would turn into an integer. */
export const float = (literal: string) => form<number>("__lit", literal);

/** `inherit name;` as an attrset or `let` value: `{ pkgs: inherited }`. */
export const inherited = Object.freeze({ __inherited: true as const }) as unknown as NixExpr;
const isInherited = (x: unknown) => typeof x === "object" && x !== null && (x as { __inherited?: boolean }).__inherited === true;

/**
 * Files of a flake that are not Nix (assets, package sources…), from its
 * locked source: `flakeSource("nixfiles")("assets/wallpaper.png")`.
 */
export const flakeSource = (flake: FlakeName) => (rel: string) => {
  const root = lock[flake]?.storePath;
  if (!root) throw new Error(`${flake} has no locked source (pnpm gen flakes)`);
  return rel === "" ? form("__lit", root) : /^[A-Za-z0-9._+\/-]+$/.test(rel) ? form("__lit", `${root}/${rel}`) : form("__lit", `(${root} + ${str(`/${rel}`)})`);
};

// ------------------------------------------------------------- flakes written in TypeScript

const ROOT_DIR = path_.resolve(import.meta.dirname, "..");

/**
 * A flake whose `.nix` files are TypeScript (features/<flake>/, from `pnpm
 * import`): each file renders back to Nix in `.alchemix/flakes/<flake>-<hash>/`,
 * which is evaluated with the flake's own locked inputs (nix/tree.nix).
 * `configuration()` adopts what it defines as a Nix.Machine / Nix.Home.
 */
export const typescriptFlake = <F extends keyof FlakeConfigurations & FlakeName>(flake: F, files: Record<string, unknown>) => {
  const rendered = Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, value]) => [rel, `# Generated by alchemix from features/${flake}/${rel.replace(/\.nix$/, ".ts")}.\n${renderExpr(value)}`] as const);
  const hash = createHash("sha256").update(JSON.stringify(rendered)).digest("hex").slice(0, 16);
  const dir = path_.join(ROOT_DIR, ".alchemix", "flakes", `${flake}-${hash}`);
  if (!fs.existsSync(dir)) {
    const tmp = `${dir}.tmp-${process.pid}`;
    for (const [rel, text] of rendered) {
      fs.mkdirSync(path_.dirname(path_.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path_.join(tmp, rel), text);
    }
    try {
      fs.renameSync(tmp, dir);
    } catch {
      fs.rmSync(tmp, { recursive: true, force: true }); // rendered concurrently: same content
    }
  }
  const url = lock[flake]?.url;
  if (!url) throw new Error(`${flake} is not a locked flake`);
  const outputs = `(import ${JSON.stringify(path_.join(ROOT_DIR, "nix", "tree.nix"))} { url = ${JSON.stringify(url)}; tree = ${JSON.stringify(dir)}; })`;
  return {
    dir,
    /** The flake's outputs, from the TypeScript files. */
    outputs: { __nix: outputs } as NixExpr,
    configuration: <K extends ConfigurationKind>(kind: K, name: Extract<keyof FlakeConfigurations[F][K], string>): FlakeConfiguration<K> => ({
      __nix: `${outputs}.${configAttr[kind]}.${JSON.stringify(name)}`,
      __configKind: kind,
    }),
  };
};

// ------------------------------------------------------------- typed modules
// A module of a known class (what `pnpm import` emits for every module it
// can place: flake-parts features, nixosSystem modules, imports,
// home-manager.users…). Its body is checked against the option types, and
// its arguments are typed: `config` reads options, `pkgs` lists packages.
// Rendering is unchanged: `module.nixos(f, fn)` is `lam(f, fn(args))`.

/**
 * A config option tree read back: `config.home.homeDirectory` is a
 * `NixExpr<string>`; groups and attrsets of options read deeper.
 */
export type Read<T> = [ValueOf<NonNullable<T>>] extends [infer X]
  ? [X] extends [never]
    ? NixExpr<any>
    : [X] extends [Package | ReadonlyArray<any> | string | number | boolean | null | Redacted.Redacted<any>]
      ? NixExpr<X>
      : [X] extends [object]
        ? { readonly [K in keyof X]-?: Read<X[K]> } & NixExpr<X>
        : NixExpr<X>
  : never;
/** The value of an option or group typed `In<X>`: X (read from its `NixApply<X>` member). */
type OptionValue<T> = T extends NixApply<infer X> ? X : never;
/** `In<X>` -> X; a plain type (the config root) as it is. */
type ValueOf<T> = [OptionValue<T>] extends [never] ? T : OptionValue<T>;
/** A group of options (`programs`), without its `In<…>`: what generated/options.ts extends. */
export type Group<T> = ValueOf<NonNullable<T>>;

/** What every module may set besides options (`imports`, `_file`, `_module.args`…). */
export type ModuleMeta = {
  imports?: In<ReadonlyArray<unknown>>;
  _class?: string;
  _file?: unknown;
  key?: unknown;
  disabledModules?: unknown;
  meta?: unknown;
  freeformType?: unknown;
  _module?: unknown;
};
/** A module's body: options set directly, or `{ options; config; }`. */
export type ModuleBody<C> = (C & ModuleMeta) | (ModuleMeta & { config?: In<C>; options?: unknown });
export type Module<C> = ModuleBody<C> | NixApply<ModuleBody<C>>;
/** A module's arguments: `config` and `pkgs` typed, the rest (`lib`, `inputs`…) any. */
export type ModuleArgs<C> = { readonly config: Read<C>; readonly pkgs: Pkgs; readonly [name: string]: any };

type ModuleOf<C> = {
  /** A module that is an attrset. */
  (body: Module<C>): NixApply;
  /** A module that is a function of its arguments (`{ config, pkgs, ... }: …`). */
  (params: Formals, fn: (args: ModuleArgs<C>) => Module<C>): NixApply;
};
const moduleOf = <C>(): ModuleOf<C> =>
  ((a: unknown, fn?: (args: unknown) => unknown) => (fn ? lam(a as Formals, fn(v)) : a)) as ModuleOf<C>;

/** `module.nixos(…)`, `module.homeManager(…)`, `module.darwin(…)` for one set of option types. */
export const typedModules = <Nixos, Home, Darwin>() => ({
  nixos: moduleOf<Nixos>(),
  homeManager: moduleOf<Home>(),
  darwin: moduleOf<Darwin>(),
});

/** Option types of NixOS, home-manager and nix-darwin, with every locked flake's modules (niri, nixvim…). */
export type { Darwin as DarwinOptions, Home as HomeOptions, Nixos as NixosOptions };

/**
 * Typed modules, written by hand or by `pnpm import`:
 *
 * ```ts
 * module.homeManager({ formals: ["config", "pkgs"], ellipsis: true }, ({ config, pkgs }) => ({
 *   home: { packages: [pkgs.eza] },
 *   programs: { niri: { settings: { input: { keyboard: { xkb: { layout: "fr" } } } } } },
 *   xdg: { configFile: { "x/y": { text: nix`home is ${config.home.homeDirectory}` } } },
 * }));
 * ```
 *
 * Bodies are checked against the options (pinned nixpkgs / home-manager /
 * nix-darwin, plus every module of the flakes in gen/flakes.json), and
 * `config` reads are typed. Pass them to `Nix.Machine` / `Nix.Home` `imports`.
 */
export const module = typedModules<Nixos, Home, Darwin>();
