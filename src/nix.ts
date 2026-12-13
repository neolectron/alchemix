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
import type { Flakes } from "../generated/flakes.ts";
import type { PackageName, Pkgs } from "../generated/packages.ts";

/** A Nix expression, rendered verbatim (in parentheses). */
export interface NixExpr {
  readonly __nix: string;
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
const lock: Record<string, { url: string; packages: string[] }> = fs.existsSync(lockFile)
  ? JSON.parse(fs.readFileSync(lockFile, "utf8"))
  : {};

/**
 * Packages of the flakes listed in gen/flakes.json, locked to the revision in
 * generated/flakes.lock.json: `flakes.zerofetch.default`.
 */
export const flakes: Flakes = Object.fromEntries(
  Object.entries(lock).map(([name, { url, packages }]) => [
    name,
    Object.fromEntries(
      packages.map((p) => [
        p,
        { __nix: `(builtins.getFlake ${JSON.stringify(url)}).packages.\${pkgs.stdenv.hostPlatform.system}.${ident(p) ? p : JSON.stringify(p)}` },
      ]),
    ),
  ]),
) as unknown as Flakes;

export const isNixExpr = (v: unknown): v is NixExpr =>
  typeof v === "object" && v !== null && typeof (v as NixExpr).__nix === "string";
const isNixApply = (v: unknown): v is NixApply =>
  typeof v === "object" && v !== null && typeof (v as NixApply).__nixApply === "string";

const str = (s: string) =>
  `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$\{/g, "\\${").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;

/** Renders a value (already free of secrets and Outputs) as a Nix expression. */
export const render = (v: unknown, indent = ""): string => {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v).includes(".") ? String(v) : `${v}.0`;
  if (typeof v === "string") return str(v);
  if (Redacted.isRedacted(v)) throw new Error("secrets must be split out before rendering");
  if (isNixExpr(v)) return `(${v.__nix})`;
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
    return `{\n${entries.map(([k, x]) => `${inner}${ident(k) ? k : str(k)} = ${render(x, inner)};`).join("\n")}\n${indent}}`;
  }
  throw new Error(`cannot render ${typeof v} as Nix`);
};

/** A NixOS / nix-darwin / home-manager module setting `config`. */
export const renderModule = (config: unknown) =>
  `# Generated by alchemix from a TypeScript config.\n{ config, lib, pkgs, ... }:\n{\n  config = ${render(config, "  ")};\n}\n`;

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
