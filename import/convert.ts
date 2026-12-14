/**
 * Nix -> TypeScript for module bodies. Values with a TypeScript form become
 * it (literals, attrsets, lists, `pkgs.x`, lib.mkDefault…); anything else is
 * kept verbatim as `raw("…")`. The scope is preserved by the caller (same
 * formals and `let`s), so raw text means what it meant in the original.
 */
import { type Node, text } from "./parse.ts";

const unparen = (n: Node): Node => (n.t === "paren" ? unparen(n.e) : n);

export interface Stats {
  typed: number;
  raw: number;
  rawChars: number;
}

export class Converter {
  readonly src: string;
  readonly packages: Set<string>;
  readonly stats: Stats = { typed: 0, raw: 0, rawChars: 0 };
  /** Helpers the generated code uses (for its import line). */
  readonly used = new Set<string>(["raw"]);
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

  raw(n: Node): string {
    const t = this.print(n);
    this.stats.raw++;
    this.stats.rawChars += t.length;
    return `raw(${JSON.stringify(t)})`;
  }

  typed(code: string) {
    this.stats.typed++;
    return code;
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

  key(k: string) {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
  }

  conv(n: Node, bound: Set<string>): string {
    const chain = this.interpChain(n);
    if (chain) return this.typed(this.template(chain, bound));
    switch (n.t) {
      case "paren":
        return this.conv(n.e, bound);
      case "int":
        return this.typed(String(n.v));
      case "float":
        // 1.0 is a float in Nix but an integer once in JavaScript.
        return Number.isInteger(n.v) ? this.raw(n) : this.typed(String(n.v));
      case "str":
        if (n.parts.every((p) => typeof p === "string")) return this.typed(JSON.stringify(n.parts.join("")));
        return this.typed(this.template(n.parts, bound));
      case "id":
        if (n.v === "true" || n.v === "false" || n.v === "null") {
          if (!bound.has(n.v)) return this.typed(n.v);
        }
        return this.raw(n);
      case "list":
        return `[${n.items.map((i) => this.conv(i, bound)).join(", ")}]`;
      case "attrs": {
        if (n.rec) return this.raw(n);
        const entries: string[] = [];
        for (const b of n.binds) {
          if (b.t === "inherit") {
            for (const name of b.names) {
              entries.push(`${this.key(name)}: ${b.from ? `raw(${JSON.stringify(`(${this.print(b.from)}).${/^[A-Za-z_][A-Za-z0-9_'-]*$/.test(name) ? name : JSON.stringify(name)}`)})` : `raw(${JSON.stringify(name)})`}`);
              this.stats.raw++;
            }
            continue;
          }
          if (b.path.length !== 1) return this.raw(n); // normalized output nests; be safe
          const k = b.path[0]!;
          const name = "static" in k ? this.key(k.static) : (this.used.add("dyn"), `[dyn(${JSON.stringify(this.print(k.dynamic))})]`);
          entries.push(`${name}: ${this.conv(b.value, bound)}`);
        }
        return `{ ${entries.join(", ")} }`;
      }
      case "select": {
        const e = n.e.t === "paren" ? n.e.e : n.e;
        if (!n.or && e.t === "id" && e.v === "pkgs" && n.path.length === 1 && "static" in n.path[0]! && this.packages.has(n.path[0].static)) {
          this.used.add("pkgs");
          const k = n.path[0].static;
          return this.typed(/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `pkgs.${k}` : `pkgs[${JSON.stringify(k)}]`);
        }
        return this.raw(n);
      }
      case "with": {
        // `with pkgs; [ a b ]`: only when every item is a package by name, not bound in scope.
        const env = n.env.t === "paren" ? n.env.e : n.env;
        const body = n.body.t === "paren" ? n.body.e : n.body;
        if (env.t === "id" && env.v === "pkgs" && body.t === "list") {
          const names = body.items.map((i) => (i.t === "paren" ? i.e : i)).map((i) => (i.t === "id" ? i.v : undefined));
          if (names.every((x) => x && !bound.has(x) && this.packages.has(x))) {
            this.used.add("pkgs");
            return `[${names.map((x) => this.typed(/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(x!) ? `pkgs.${x}` : `pkgs[${JSON.stringify(x)}]`)).join(", ")}]`;
          }
        }
        return this.raw(n);
      }
      case "op":
        if (n.op === "+") {
          const parts = this.concat(n);
          if (parts) return this.typed(this.template(parts, bound));
        }
        return this.raw(n);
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
        if (fn === "builtins.fromJSON" && args.length === 1 && unparen(args[0]!).t === "str" && /^[0-9.eE+-]+$/.test(String((unparen(args[0]!) as { parts: unknown[] }).parts[0]))) {
          const lit = unparen(args[0]!);
          const v = lit.t === "str" ? String(lit.parts[0]) : "";
          // An integer-valued float would become an int once in JavaScript.
          if (Number.isInteger(Number(v))) return this.raw(n);
          return this.typed(String(Number(v)) === v.replace(/^0+(?=\d)/, "") ? String(Number(v)) : `raw(${JSON.stringify(v)})`);
        }
        return this.raw(n);
      }
      default:
        return this.raw(n);
    }
  }

  helper(name: string, args: Node[], bound: Set<string>) {
    this.used.add(name);
    this.stats.typed++;
    return `${name}(${args.map((a) => this.conv(a, bound)).join(", ")})`;
  }
}
