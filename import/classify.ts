/**
 * Where a file puts modules, and of which class: the importer types a
 * module's body against that class's options. A module is placed by where
 * it appears, as Nix itself would read it:
 *
 * - `flake.modules.<class>.<name>` (flake-parts), `nixosModules.<name>`,
 *   `homeModules.<name>`, `darwinModules.<name>`;
 * - the `modules` list of `nixosSystem`, `darwinSystem`,
 *   `homeManagerConfiguration`;
 * - inside a module: `imports`, `home-manager.users.<user>`,
 *   `home-manager.sharedModules`, `specialisation.<name>.configuration`;
 * - a path in one of those places: the whole file is a module of that class.
 */
import type { Node } from "./parse.ts";

export type Cls = "nixos" | "homeManager" | "darwin";

const unparen = (n: Node): Node => (n.t === "paren" ? unparen(n.e) : n);

/** Static name of a key, or "*" when computed. */
const keyName = (k: { static: string } | { dynamic: Node }) => ("static" in k ? k.static : "*");

/** The last attribute name of a function call's head: `inputs.nixpkgs.lib.nixosSystem` -> nixosSystem. */
const headName = (n: Node): string | undefined => {
  let f = unparen(n);
  while (f.t === "app") f = unparen(f.f);
  if (f.t === "id") return f.v;
  if (f.t === "select" && f.path.length) return keyName(f.path[f.path.length - 1]!);
};

const spine = (n: Node) => {
  const out: Node[] = [];
  let cur = unparen(n);
  while (cur.t === "app") {
    out.unshift(cur.arg);
    cur = unparen(cur.f);
  }
  out.unshift(cur);
  return out;
};

const MK_PASS = new Set(["mkIf", "mkMerge", "mkDefault", "mkForce", "mkOverride", "mkBefore", "mkAfter", "mkOrder"]);
const SYSTEMS: Record<string, Cls> = { nixosSystem: "nixos", darwinSystem: "darwin", homeManagerConfiguration: "homeManager" };
const MODULE_SETS: Record<string, Cls> = {
  nixosModules: "nixos",
  darwinModules: "darwin",
  homeModules: "homeManager",
  homeManagerModules: "homeManager",
};
const META = new Set(["_class", "_file", "key", "disabledModules", "meta", "freeformType", "options", "_module"]);

export interface Sites {
  /** Module nodes of this file and their class. */
  modules: Map<Node, Cls>;
  /** Absolute paths this file uses as modules, and their class. */
  files: Array<[path: string, cls: Cls]>;
}

/** Module sites of one file; `top` is the class of the file itself, when it is a module. */
export const classify = (ast: Node, top?: Cls): Sites => {
  const modules = new Map<Node, Cls>();
  const files: Sites["files"] = [];

  const moduleAt = (n: Node, cls: Cls) => {
    n = unparen(n);
    if (n.t === "path") return void files.push([n.v, cls]);
    if (n.t === "lambda") {
      modules.set(n, cls);
      return body(n.body, cls);
    }
    if ((n.t === "attrs" && !n.rec) || n.t === "let") {
      modules.set(n, cls);
      return body(n, cls);
    }
    any(n, []);
  };

  const list = (n: Node, cls: Cls) => {
    n = unparen(n);
    if (n.t === "list") return n.items.forEach((i) => moduleAt(i, cls));
    if (n.t === "op" && n.op === "++") return list(n.l, cls), list(n.r, cls);
    any(n, []);
  };

  /** A module's body (after its arguments). */
  const body = (n: Node, cls: Cls) => {
    n = unparen(n);
    if (n.t === "let") {
      n.binds.forEach((b) => b.t === "bind" ? any(b.value, []) : b.from && any(b.from, []));
      return body(n.body, cls);
    }
    if (n.t === "attrs" && !n.rec) {
      for (const b of n.binds) {
        if (b.t === "inherit") continue;
        const keys = b.path.map(keyName);
        if (keys[0] === "imports" && keys.length === 1) list(b.value, cls);
        else if (keys[0] === "config") config(b.value, cls, keys.slice(1));
        else if (META.has(keys[0]!)) any(b.value, []);
        else config(b.value, cls, keys);
      }
      return;
    }
    if (n.t === "app" && MK_PASS.has(headName(n) ?? "")) return config(n, cls, []);
    any(n, []);
  };

  /** A config value at `path` (relative to the config root) of a module of `cls`. */
  const config = (n: Node, cls: Cls, path: string[]) => {
    const [a, b, c, d] = path;
    if (cls !== "homeManager" && a === "home-manager" && b === "users" && c && path.length === 3) return moduleAt(n, "homeManager");
    if (cls !== "homeManager" && a === "home-manager" && b === "sharedModules" && path.length === 2) return list(n, "homeManager");
    if (cls === "nixos" && a === "specialisation" && c === "configuration" && d === undefined && b) return moduleAt(n, cls);
    n = unparen(n);
    if (n.t === "attrs" && !n.rec) {
      for (const bd of n.binds) {
        if (bd.t === "inherit") continue;
        config(bd.value, cls, [...path, ...bd.path.map(keyName)]);
      }
      return;
    }
    if (n.t === "let") {
      n.binds.forEach((bd) => bd.t === "bind" ? any(bd.value, []) : bd.from && any(bd.from, []));
      return config(n.body, cls, path);
    }
    if (n.t === "app" && MK_PASS.has(headName(n) ?? "")) {
      const [, ...args] = spine(n);
      for (const x of args) {
        const u = unparen(x);
        if (u.t === "list") u.items.forEach((i) => config(i, cls, path));
        else config(x, cls, path);
      }
      return;
    }
    any(n, []);
  };

  /** Anywhere else: look for flake outputs and system calls; `path` is the attribute path so far. */
  const any = (n: Node, path: string[]): void => {
    n = unparen(n);
    switch (n.t) {
      case "attrs":
        for (const b of n.binds) {
          if (b.t === "inherit") {
            if (b.from) any(b.from, []);
            continue;
          }
          const p = [...path, ...b.path.map(keyName)];
          const i = p.lastIndexOf("modules");
          const viaParts = i >= 1 && p.length === i + 3 && p.slice(0, i).includes("flake") && ["nixos", "homeManager", "darwin"].includes(p[i + 1]!);
          const set = p.length >= 2 ? MODULE_SETS[p[p.length - 2]!] : undefined;
          if (viaParts) moduleAt(b.value, p[i + 1] as Cls);
          else if (set && p.length === p.lastIndexOf(p[p.length - 2]!) + 2) moduleAt(b.value, set);
          else any(b.value, p);
        }
        return;
      case "app": {
        const h = headName(n);
        const [f, ...args] = spine(n);
        if (h && SYSTEMS[h] && args.length) {
          const arg = unparen(args[0]!);
          if (arg.t === "attrs") {
            for (const b of arg.binds) {
              if (b.t === "bind" && b.path.length === 1 && keyName(b.path[0]!) === "modules") list(b.value, SYSTEMS[h]);
              else if (b.t === "bind") any(b.value, []);
            }
            args.slice(1).forEach((x) => any(x, []));
            return any(f!, []);
          }
        }
        if (h && MK_PASS.has(h)) return args.forEach((x) => any(x, path));
        any(f!, []);
        return args.forEach((x) => any(x, []));
      }
      case "let":
        n.binds.forEach((b) => (b.t === "bind" ? any(b.value, []) : b.from && any(b.from, [])));
        return any(n.body, path);
      case "lambda":
        n.formals?.forEach((x) => x.default && any(x.default, []));
        return any(n.body, path);
      case "list":
        return n.items.forEach((x) => any(x, []));
      case "with":
        any(n.env, []);
        return any(n.body, path);
      case "assert":
        any(n.cond, []);
        return any(n.body, path);
      case "if":
        any(n.cond, []);
        any(n.then, path);
        return any(n.else, path);
      case "op":
        any(n.l, []);
        return any(n.r, []);
      case "not":
      case "neg":
        return any(n.e, []);
      case "select":
        any(n.e, []);
        if (n.or) any(n.or, []);
        return;
      case "has":
        return any(n.e, []);
      case "str":
        return n.parts.forEach((p) => typeof p !== "string" && any(p, []));
      default:
        return;
    }
  };

  if (top) moduleAt(ast, top);
  else any(ast, []);
  return { modules, files };
};
