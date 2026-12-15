/**
 * Nix -> TypeScript, for whole files. Every construct has a TypeScript form
 * (src/nix.ts): literals, attrsets, lists, `pkgs.x`, lib.mkDefault…, and
 * variables (`v.x`), functions (`lam`), `let`, `with`, operators, calls.
 * Variables keep their Nix scoping, so the result means exactly the
 * original. `raw("…")` is left only for what has no form.
 */
import type { Cls } from "./classify.ts";
import { type Bind, type Node, text } from "./parse.ts";

/** Option names of a class: `{ programs: { g: { tmux: { g: { enable: {} } } } } }`. */
export type Shape = Record<string, { g?: Shape }>;

const unparen = (n: Node): Node => (n.t === "paren" ? unparen(n.e) : n);

export interface Stats {
  typed: number;
  /** Modules typed by their class's options (`module.nixos(…)`…). */
  modules: number;
  /** `config.x.y` reads typed from the options. */
  typedReads: number;
  /** References to Nix variables (`v.x`), resolved by Nix's scoping. */
  refs: number;
  raw: number;
  rawChars: number;
}

export class Converter {
  readonly src: string;
  readonly packages: Set<string>;
  readonly stats: Stats = { typed: 0, modules: 0, typedReads: 0, refs: 0, raw: 0, rawChars: 0 };
  /** Helpers the generated code uses (for its import line). */
  readonly used = new Set<string>();
  constructor(src: string, packages: Set<string>) {
    this.src = src;
    this.packages = packages;
  }

  /** `builtins.seq "__alchemixInterp" <chain>`: an interpolated string (floats.ts). */
  interpChain(n: Node): Node[] | undefined {
    const [f, ...args] = this.spine(unparen(n));
    if (args.length !== 2 || this.libFn(f!, new Set()) !== "builtins.seq") return;
    const tag = unparen(args[0]!);
    if (tag.t !== "str" || tag.parts[0] !== "__alchemixInterp") return;
    const parts: Node[] = [];
    const walk = (x: Node) => {
      x = unparen(x);
      if (x.t === "op" && x.op === "+") { walk(x.l); walk(x.r); } else parts.push(x);
    };
    walk(args[1]!);
    return parts;
  }

  /** Children of a node, for {@link print}. */
  children(n: Node): Node[] {
    switch (n.t) {
      case "str": return n.parts.filter((p): p is Node => typeof p !== "string");
      case "list": return n.items;
      case "attrs": return n.binds.flatMap((b) => (b.t === "bind" ? [...b.path.flatMap((k) => ("dynamic" in k ? [k.dynamic] : [])), b.value] : b.from ? [b.from] : []));
      case "select": return [n.e, ...n.path.flatMap((k) => ("dynamic" in k ? [k.dynamic] : [])), ...(n.or ? [n.or] : [])];
      case "has": return [n.e];
      case "app": return [n.f, n.arg];
      case "op": return [n.l, n.r];
      case "not": case "neg": case "paren": return [n.e];
      case "lambda": return [...(n.formals?.flatMap((f) => (f.default ? [f.default] : [])) ?? []), n.body];
      case "let": return [...n.binds.flatMap((b) => (b.t === "bind" ? [b.value] : b.from ? [b.from] : [])), n.body];
      case "with": return [n.env, n.body];
      case "assert": return [n.cond, n.body];
      case "if": return [n.cond, n.then, n.else];
      default: return [];
    }
  }

  /** Nix source of a node, with marked interpolated strings rebuilt. */
  print(n: Node): string {
    const chain = this.interpChain(n);
    if (chain) {
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$\{/g, "\\${").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
      return `"${this.merge(chain).map((p) => (typeof p === "string" ? esc(p) : `\${${this.print(p)}}`)).join("")}"`;
    }
    let out = "";
    let at = n.s[0];
    const visit = (x: Node) => {
      for (const c of this.children(x)) {
        if (this.interpChain(c)) {
          out += text(this.src, { s: [at, c.s[0]] });
          out += this.print(c);
          at = c.s[1];
        } else visit(c);
      }
    };
    visit(n);
    return out + text(this.src, { s: [at, n.s[1]] });
  }

  /** Raw count per node kind (what is left to convert). */
  readonly rawKinds: Record<string, number> = {};

  raw(n: Node): string {
    const k = n.t === "app" ? `app:${this.headName(n)}` : n.t === "op" ? `op:${n.op}` : n.t;
    this.rawKinds[k] = (this.rawKinds[k] ?? 0) + 1;
    const t = this.print(n);
    this.stats.raw++;
    this.stats.rawChars += t.length;
    this.used.add("raw");
    return `raw(${JSON.stringify(t)})`;
  }

  typed(code: string) {
    this.stats.typed++;
    return code;
  }

  /** Name of an application's head, for stats: `lib.x`, `pkgs.x`, `f`. */
  headName(n: Node): string {
    const f = unparen(this.spine(n)[0]!);
    if (f.t === "id") return f.v;
    if (f.t === "select") {
      const e = unparen(f.e);
      return `${e.t === "id" ? e.v : "?"}.${f.path.map((k) => ("static" in k ? k.static : "${}")).join(".")}`;
    }
    return f.t;
  }

  /** `lib.<fn>` with `lib` bound by the scope (the module's own `lib`). */
  libFn(n: Node, bound: Set<string>): string | undefined {
    if (n.t === "paren") return this.libFn(n.e, bound);
    if (n.t !== "select" || n.or || n.path.length !== 1 || !("static" in n.path[0]!)) return;
    const e = n.e.t === "paren" ? n.e.e : n.e;
    if (e.t === "id" && e.v === "lib" && bound.has("lib")) return n.path[0].static;
    if (e.t === "id" && e.v === "builtins" && !bound.has("builtins")) return `builtins.${n.path[0].static}`;
  }

  /** Flattens an application `f a b` into [f, a, b]. */
  spine(n: Node): Node[] {
    const out: Node[] = [];
    let cur = n;
    while (cur.t === "app") { out.unshift(cur.arg); cur = cur.f; }
    out.unshift(cur);
    return out;
  }

  /** `"a" + b + "c"` with a string literal first: a string, as a template. */
  concat(n: Node): Node[] | undefined {
    const parts: Node[] = [];
    const walk = (x: Node) => {
      if (x.t === "op" && x.op === "+") { walk(x.l); walk(x.r); } else parts.push(x);
    };
    walk(n);
    const first = parts[0]!.t === "paren" ? (parts[0] as { e: Node }).e : parts[0]!;
    return first.t === "str" ? parts : undefined;
  }

  /**
   * Adjacent literal parts joined: Nix prints `''${x}` (a literal `${`) as
   * `"$" + "{x}"`, which must not become an interpolation once joined.
   */
  merge(parts: Array<string | Node>): Array<string | Node> {
    const out: Array<string | Node> = [];
    const lit = (p: string | Node) =>
      typeof p === "string" ? p : p.t === "str" && p.parts.every((x) => typeof x === "string") ? p.parts.join("") : undefined;
    for (const p of parts) {
      const l = lit(p);
      if (l !== undefined && typeof out[out.length - 1] === "string") out[out.length - 1] += l;
      else if (l !== undefined) out.push(l);
      else if (typeof p !== "string" && p.t === "str") out.push(...this.merge(p.parts));
      else out.push(p);
    }
    // A nested string's parts may have created new neighbours.
    return out.length === parts.length ? out : out.reduce<Array<string | Node>>((a, p) => {
      if (typeof p === "string" && typeof a[a.length - 1] === "string") a[a.length - 1] += p;
      else a.push(p);
      return a;
    }, []);
  }

  template(parts: Array<string | Node>, bound: Set<string>): string {
    let s = "";
    for (const p of this.merge(parts)) {
      if (typeof p === "string") s += p.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
      else s += `\${${this.conv(p, bound)}}`;
    }
    this.used.add("nix");
    return `nix\`${s}\``;
  }

  /** A JS property name: `a` or `"a-b"`. */
  key(k: string) {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) && k !== "__proto__" ? k : JSON.stringify(k);
  }

  /**
   * A variable and static attribute names. `config.x.y` of a typed module
   * (an option path its class has) stays `config.x.y`, typed; any other
   * variable is `v.name…`, resolved by Nix's scoping, untyped.
   */
  refCode(names: string[], bound: Set<string>) {
    const props = (ks: string[]) => ks.map((k) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`)).join("");
    const cls = Converter.typedCls(bound, names[0]!);
    if (cls && names[0] === "config" && this.shapeHas(cls, names.slice(1))) {
      this.stats.typedReads++;
      return `config${props(names.slice(1))}`;
    }
    if (cls && names[0] === "pkgs" && names.length === 1) return "pkgs";
    this.used.add("v");
    this.stats.refs++;
    return `v${props(names)}`;
  }

  /** Module classes, per node (classify.ts) and their option names (generated/shape). */
  sites = new Map<Node, Cls>();
  shapes: Partial<Record<Cls, Shape>> = {};
  /** Whether the file uses `module` (typed modules, from the flake's _types.ts). */
  usesModule = false;
  private skipSite: Node | undefined;

  /** Whether `path` is an option (or a group of options) of `cls`. */
  shapeHas(cls: Cls, path: string[]): boolean {
    let node = this.shapes[cls];
    if (!node) return false;
    for (let i = 0; i < path.length; i++) {
      const e: { g?: Shape } | undefined = Object.hasOwn(node, path[i]!) ? node[path[i]!] : undefined;
      if (!e) return false;
      if (!e.g) return i === path.length - 1;
      node = e.g;
    }
    return true;
  }

  static readonly CLASSES: Cls[] = ["nixos", "homeManager", "darwin"];
  /** `module.<name>` of each class. */
  static readonly API: Record<Cls, string> = { nixos: "nixos", homeManager: "home", darwin: "darwin" };
  /** The class a variable is the typed argument of (`config`/`pkgs` of a typed module). */
  static typedCls(bound: Set<string>, name: string): Cls | undefined {
    return Converter.CLASSES.find((c) => bound.has(`\0${name}:${c}`));
  }
  /** `bound` plus `names` (which shadow typed arguments of the same name). */
  static scope(bound: Set<string>, names: Iterable<string>) {
    const s = new Set(bound);
    for (const n of names) {
      s.add(n);
      for (const c of Converter.CLASSES) s.delete(`\0${n}:${c}`);
    }
    return s;
  }
  static bindNames(bs: Bind[]) {
    return bs.flatMap((b) => (b.t === "inherit" ? b.names : "static" in b.path[0]! ? [b.path[0].static] : []));
  }

  /** A module of a known class: `module.<cls>(…)`, its body typed by that class's options. */
  convModule(n: Node, cls: Cls, bound: Set<string>): string {
    this.usesModule = true;
    this.stats.modules++;
    if (n.t === "lambda") {
      const names = Converter.formalNames(n);
      const inner = Converter.scope(bound, names);
      const typed = n.formals ? ["config", "pkgs"].filter((x) => names.includes(x) && n.arg !== x) : [];
      for (const t of typed) inner.add(`\0${t}:${cls}`);
      const params = this.params(n, inner);
      return `module.${Converter.API[cls]}(${params}, (${typed.length ? `{ ${typed.join(", ")} }` : ""}) => (${this.conv(n.body, inner)}))`;
    }
    this.skipSite = n;
    return `module.${Converter.API[cls]}(() => (${this.conv(n, bound)}))`;
  }

  /** A lambda's parameters as `lam`/`module` take them. */
  params(n: Extract<Node, { t: "lambda" }>, inner: Set<string>) {
    if (!n.formals) return JSON.stringify(n.arg);
    const fs = n.formals.map((f) => (f.default ? `[${JSON.stringify(f.name)}, ${this.conv(f.default, inner)}]` : JSON.stringify(f.name)));
    return `{ formals: [${fs.join(", ")}]${n.ellipsis ? ", ellipsis: true" : ""}${n.arg ? `, at: ${JSON.stringify(n.arg)}` : ""} }`;
  }

  /** `a.b.c` (a variable and static names) as its names, if it is one. */
  staticChain(n: Node, bound: Set<string>): string[] | undefined {
    n = unparen(n);
    if (n.t === "id") return ["true", "false", "null"].includes(n.v) && !bound.has(n.v) ? undefined : [n.v];
    if (n.t === "select" && !n.or && n.path.every((k) => "static" in k)) {
      const base = this.staticChain(n.e, bound);
      return base && [...base, ...n.path.map((k) => (k as { static: string }).static)];
    }
  }

  call(name: string, args: string[]) {
    this.used.add(name);
    return `${name}(${args.join(", ")})`;
  }

  /** Names bound by a lambda's arguments or a `let`. */
  static formalNames(n: Extract<Node, { t: "lambda" }>) {
    return [...(n.formals?.map((f) => f.name) ?? []), ...(n.arg ? [n.arg] : [])];
  }

  /**
   * Bindings of a `let` / attrset as TS `[name, value]` pairs or object
   * entries; undefined when one can't be expressed (multi-part names).
   */
  binds(bs: Bind[], bound: Set<string>, asObject: boolean): string[] | undefined {
    const out: string[] = [];
    for (const b of bs) {
      if (b.t === "inherit") {
        for (const name of b.names) {
          const from = b.from && unparen(b.from);
          const chain = from && this.staticChain(from, bound);
          const value = chain
            ? this.refCode([...chain, name], bound)
            : b.from
              ? this.call("sel", [this.conv(b.from, bound), JSON.stringify(name)])
              : (this.used.add("inherited"), "inherited");
          this.stats.typed++;
          out.push(asObject ? `${this.key(name)}: ${value}` : `[${JSON.stringify(name)}, ${value}]`);
        }
        continue;
      }
      if (b.path.length !== 1) return;
      const k = b.path[0]!;
      if (!("static" in k) && !asObject) return;
      const name = "static" in k ? (asObject ? this.key(k.static) : JSON.stringify(k.static)) : `[${this.call("dyn", [this.conv(k.dynamic, bound)])}]`;
      const value = this.conv(b.value, bound);
      out.push(asObject ? `${name}: ${value}` : `[${name}, ${value}]`);
    }
    return out;
  }

  conv(n: Node, bound: Set<string>): string {
    const site = this.sites.get(n);
    if (site && this.skipSite !== n) return this.convModule(n, site, bound);
    if (this.skipSite === n) this.skipSite = undefined;
    const chain = this.interpChain(n);
    if (chain) return this.typed(this.template(chain, bound));
    switch (n.t) {
      case "paren":
        return this.conv(n.e, bound);
      case "int":
        return this.typed(String(n.v));
      case "float":
        return this.typed(this.call("float", [JSON.stringify(text(this.src, n))]));
      case "str":
        if (n.parts.every((p) => typeof p === "string")) return this.typed(JSON.stringify(n.parts.join("")));
        return this.typed(this.template(n.parts, bound));
      case "id":
        if ((n.v === "true" || n.v === "false" || n.v === "null") && !bound.has(n.v)) return this.typed(n.v);
        return this.refCode([n.v], bound);
      case "path":
        return this.typed(this.pathCode(n.v, this.inSrc));
      case "list":
        return `[${n.items.map((i) => this.conv(i, bound)).join(", ")}]`;
      case "attrs": {
        const inner = n.rec ? Converter.scope(bound, Converter.bindNames(n.binds)) : bound;
        const entries: string[] = [];
        for (const b of n.binds) {
          // `src = …`: a package's sources, read from the original files.
          const wasSrc = this.inSrc;
          if (b.t === "bind" && b.path.length === 1 && "static" in b.path[0]! && b.path[0].static === "src") this.inSrc = true;
          const e = this.binds([b], inner, true);
          this.inSrc = wasSrc;
          if (!e) return this.raw(n);
          entries.push(...e);
        }
        const obj = `{ ${entries.join(", ")} }`;
        return n.rec ? this.call("rec", [obj]) : obj;
      }
      case "select": {
        const e = unparen(n.e);
        const statics = n.path.every((k) => "static" in k) ? n.path.map((k) => (k as { static: string }).static) : undefined;
        if (!n.or && e.t === "id" && e.v === "pkgs" && statics?.length === 1 && this.packages.has(statics[0]!)) {
          this.used.add("pkgs");
          return this.typed(/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(statics[0]!) ? `pkgs.${statics[0]}` : `pkgs[${JSON.stringify(statics[0])}]`);
        }
        const keys = n.path.map((k) => ("static" in k ? JSON.stringify(k.static) : this.conv(k.dynamic, bound)));
        if (n.or) return this.call("selOr", [this.conv(n.e, bound), `[${keys.join(", ")}]`, this.conv(n.or, bound)]);
        if (statics && e.t === "id" && !["true", "false", "null"].includes(e.v)) return this.refCode([e.v, ...statics], bound);
        return this.call("sel", [this.conv(n.e, bound), ...keys]);
      }
      case "has":
        return this.call("has", [this.conv(n.e, bound), ...n.path.map((k) => ("static" in k ? JSON.stringify(k.static) : this.conv(k.dynamic, bound)))]);
      case "with": {
        // `with pkgs; [ a b ]`: only when every item is a package by name, not bound in scope.
        const env = unparen(n.env);
        const body = unparen(n.body);
        if (env.t === "id" && env.v === "pkgs" && body.t === "list") {
          const names = body.items.map(unparen).map((i) => (i.t === "id" ? i.v : undefined));
          if (names.every((x) => x && !bound.has(x) && this.packages.has(x))) {
            this.used.add("pkgs");
            return `[${names.map((x) => this.typed(/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(x!) ? `pkgs.${x}` : `pkgs[${JSON.stringify(x)}]`)).join(", ")}]`;
          }
        }
        return this.call("withScope", [this.conv(n.env, bound), this.conv(n.body, bound)]);
      }
      case "op":
        if (n.op === "+") {
          const parts = this.concat(n);
          if (parts) return this.typed(this.template(parts, bound));
        }
        {
          // `./. + "/bin/x"`: a directory used to reach the files under it
          // (package sources), read from the original files like `src`.
          const wasSrc = this.inSrc;
          if (n.op === "+" && unparen(n.l).t === "path") this.inSrc = true;
          const l = this.conv(n.l, bound);
          this.inSrc = wasSrc;
          return this.call("op", [l, JSON.stringify(n.op), this.conv(n.r, bound)]);
        }
      case "not":
        return this.call("not", [this.conv(n.e, bound)]);
      case "neg":
        return this.call("neg", [this.conv(n.e, bound)]);
      case "if":
        return this.call("ifElse", [this.conv(n.cond, bound), this.conv(n.then, bound), this.conv(n.else, bound)]);
      case "assert":
        return this.call("assertThen", [this.conv(n.cond, bound), this.conv(n.body, bound)]);
      case "lambda": {
        const inner = Converter.scope(bound, Converter.formalNames(n));
        return this.call("lam", [this.params(n, inner), this.conv(n.body, inner)]);
      }
      case "let": {
        const inner = Converter.scope(bound, Converter.bindNames(n.binds));
        const bs = this.binds(n.binds, inner, false);
        if (!bs) return this.raw(n);
        return this.call("letIn", [`[${bs.join(", ")}]`, this.conv(n.body, inner)]);
      }
      case "app": {
        const [f, ...args] = this.spine(n);
        const fn = this.libFn(f!, bound);
        const one = ["mkDefault", "mkForce", "mkBefore", "mkAfter", "getExe"];
        if (fn && one.includes(fn) && args.length === 1) return this.helper(fn, args, bound);
        if (fn === "builtins.toJSON" && args.length === 1) return this.helper("toJSON", args, bound);
        if (fn === "mkOrder" && args.length === 2) return this.helper("mkOrder", args, bound);
        if (fn === "mkOverride" && args.length === 2) return this.helper("mkOverride", args, bound);
        if (fn === "mkIf" && args.length === 2) return this.helper("mkIf", args, bound);
        if (fn === "mkMerge" && args.length === 1) return this.helper("mkMerge", args, bound);
        const lit = args.length === 1 ? unparen(args[0]!) : undefined;
        if (fn === "builtins.fromJSON" && lit?.t === "str" && lit.parts.length === 1 && /^[0-9.eE+-]+$/.test(String(lit.parts[0]))) {
          // A float literal marked by floats.ts: kept exactly as written.
          return this.typed(this.call("float", [JSON.stringify(String(lit.parts[0]))]));
        }
        return this.call("call", [this.conv(f!, bound), ...args.map((a) => this.conv(a, bound))]);
      }
      default:
        return this.raw(n);
    }
  }

  /** Inside a `src = …` value: paths are package sources (original files). */
  inSrc = false;

  /** How an absolute path from `--parse` is written; set by the importer. */
  pathCode: (abs: string, inSrc: boolean) => string = (abs) => this.call("path", [JSON.stringify(abs)]);

  helper(name: string, args: Node[], bound: Set<string>) {
    this.used.add(name);
    this.stats.typed++;
    return `${name}(${args.map((a) => this.conv(a, bound)).join(", ")})`;
  }
}
