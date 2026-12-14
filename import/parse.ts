import { unmarkFloats } from "./floats.ts";
/**
 * A parser for Nix expressions as `nix-instantiate --parse` prints them.
 *
 * That output is normalized by Nix itself: relative paths are absolute,
 * indented strings are plain strings, `a.b = 1` is nested, and compound
 * subexpressions are parenthesized. Every node keeps its source span, so
 * anything the importer does not translate is kept verbatim (`raw`).
 */

export type Node =
  | { t: "int" | "float"; v: number; s: Span }
  | { t: "str"; parts: Array<string | Node>; s: Span }
  | { t: "path"; v: string; s: Span }
  | { t: "id"; v: string; s: Span }
  | { t: "list"; items: Node[]; s: Span }
  | { t: "attrs"; rec: boolean; binds: Bind[]; s: Span }
  | { t: "select"; e: Node; path: Key[]; or?: Node; s: Span }
  | { t: "has"; e: Node; path: Key[]; s: Span }
  | { t: "app"; f: Node; arg: Node; s: Span }
  | { t: "op"; op: string; l: Node; r: Node; s: Span }
  | { t: "not" | "neg"; e: Node; s: Span }
  | { t: "lambda"; arg?: string; formals?: Formal[]; ellipsis: boolean; body: Node; s: Span }
  | { t: "let"; binds: Bind[]; body: Node; s: Span }
  | { t: "with"; env: Node; body: Node; s: Span }
  | { t: "assert"; cond: Node; body: Node; s: Span }
  | { t: "if"; cond: Node; then: Node; else: Node; s: Span }
  | { t: "paren"; e: Node; s: Span };

export type Span = [number, number];
/** An attribute name: static, or `${expr}` / `"…${expr}…"`. */
export type Key = { static: string } | { dynamic: Node };
export type Bind =
  | { t: "bind"; path: Key[]; value: Node; s: Span }
  | { t: "inherit"; from?: Node; names: string[]; s: Span };
export type Formal = { name: string; default?: Node };

type Tok = { k: string; v: string; s: number; e: number };

const KEYWORDS = new Set(["let", "in", "with", "rec", "inherit", "if", "then", "else", "assert"]);
const ID = /[A-Za-z_][A-Za-z0-9_'-]*/y;
const NUM = /(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|[0-9]+(?:[eE][+-]?[0-9]+)?/y;
const PATH = /(?:~|\.{0,2})?(?:\/[A-Za-z0-9._+-]+)+\/?|<[A-Za-z0-9._+\/-]+>/y;
const URI = /[a-zA-Z][a-zA-Z0-9+.-]*:[a-zA-Z0-9%\/?:@&=+$,_.!~*'-]+/y;
const OPS = ["...", "++", "//", "==", "!=", "<=", ">=", "->", "&&", "||", "${", "+", "-", "*", "/", "<", ">", "!", "?", ".", "@", ":", ";", ",", "=", "(", ")", "{", "}", "[", "]"];

export class ParseError extends Error {}

export const parse = (src: string): Node => new Parser(src).top();

class Parser {
  i = 0;
  toks: Tok[] = [];
  readonly src: string;
  constructor(src: string) {
    this.src = src;
    this.lex(0, false);
  }

  // ------------------------------------------------------------------ lexer
  /** Lexes from `pos`; inside `${…}` stops at the matching `}`. Returns the end. */
  lex(pos: number, interp: boolean): number {
    const s = this.src;
    let depth = 0;
    while (pos < s.length) {
      const c = s[pos]!;
      if (/\s/.test(c)) { pos++; continue; }
      if (c === "#") { while (pos < s.length && s[pos] !== "\n") pos++; continue; }
      if (s.startsWith("/*", pos)) { pos = s.indexOf("*/", pos + 2) + 2; continue; }
      if (c === '"') { pos = this.lexString(pos); continue; }
      if (interp && c === "}" && depth === 0) return pos;
      const at = (re: RegExp) => { re.lastIndex = pos; const m = re.exec(s); return m && m.index === pos ? m[0] : undefined; };
      let m: string | undefined;
      if ((m = at(PATH)) && (!m.startsWith("<") || /^<[A-Za-z]/.test(m))) {
        this.toks.push({ k: "path", v: m, s: pos, e: pos + m.length }); pos += m.length; continue;
      }
      if ((m = at(URI)) && /^[a-z][a-z0-9+.-]*:\/\//i.test(m)) {
        this.toks.push({ k: "uri", v: m, s: pos, e: pos + m.length }); pos += m.length; continue;
      }
      if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[pos + 1] ?? ""))) {
        m = at(NUM)!;
        this.toks.push({ k: /[.eE]/.test(m) ? "float" : "int", v: m, s: pos, e: pos + m.length }); pos += m.length; continue;
      }
      if ((m = at(ID))) { this.toks.push({ k: KEYWORDS.has(m) ? m : "id", v: m, s: pos, e: pos + m.length }); pos += m.length; continue; }
      const op = OPS.find((o) => s.startsWith(o, pos));
      if (!op) throw new ParseError(`unexpected ${JSON.stringify(c)} at ${pos}: ${s.slice(pos, pos + 40)}`);
      if (op === "{" ) depth++;
      if (op === "}") depth--;
      if (op === "${") {
        this.toks.push({ k: "${", v: op, s: pos, e: pos + 2 });
        pos = this.lex(pos + 2, true);
        this.toks.push({ k: "}", v: "}", s: pos, e: pos + 1 });
        pos++;
        continue;
      }
      this.toks.push({ k: op, v: op, s: pos, e: pos + op.length });
      pos += op.length;
    }
    return pos;
  }

  /** A string becomes: strstart, (strpart | ${ … })*, strend. */
  lexString(pos: number): number {
    const s = this.src;
    this.toks.push({ k: "strstart", v: '"', s: pos, e: pos + 1 });
    pos++;
    let buf = "";
    let bufStart = pos;
    const flush = () => { if (buf) this.toks.push({ k: "strpart", v: buf, s: bufStart, e: pos }); buf = ""; };
    while (pos < s.length) {
      const c = s[pos]!;
      if (c === "\\") {
        const n = s[pos + 1]!;
        buf += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
        pos += 2;
        continue;
      }
      if (c === '"') { flush(); this.toks.push({ k: "strend", v: '"', s: pos, e: pos + 1 }); return pos + 1; }
      if (s.startsWith("${", pos)) {
        flush();
        this.toks.push({ k: "${", v: "${", s: pos, e: pos + 2 });
        pos = this.lex(pos + 2, true);
        this.toks.push({ k: "}", v: "}", s: pos, e: pos + 1 });
        pos++;
        bufStart = pos;
        continue;
      }
      buf += c;
      pos++;
    }
    throw new ParseError("unterminated string");
  }

  // ------------------------------------------------------------------ parser
  peek(o = 0) { return this.toks[this.i + o]; }
  next() { return this.toks[this.i++]!; }
  is(k: string, o = 0) { return this.peek(o)?.k === k; }
  eat(k: string) {
    const t = this.next();
    if (t?.k !== k) throw new ParseError(`expected ${k}, got ${t?.k} ${JSON.stringify(t?.v)} at ${t?.s}: ${this.src.slice(t?.s ?? 0, (t?.s ?? 0) + 60)}`);
    return t;
  }
  start() { return this.peek()?.s ?? this.src.length; }
  end() { return this.toks[this.i - 1]!.e; }

  top(): Node {
    const n = this.expr();
    if (this.i < this.toks.length) throw new ParseError(`trailing input at ${this.peek()!.s}`);
    return n;
  }

  expr(): Node {
    const s = this.start();
    const t = this.peek();
    if (!t) throw new ParseError("unexpected end");
    if (t.k === "let" && !this.is("{", 1)) {
      this.next();
      const binds = this.binds("in");
      this.eat("in");
      const body = this.expr();
      return { t: "let", binds, body, s: [s, this.end()] };
    }
    if (t.k === "with") {
      this.next();
      const env = this.expr();
      this.eat(";");
      return { t: "with", env, body: this.expr(), s: [s, this.end()] };
    }
    if (t.k === "assert") {
      this.next();
      const cond = this.expr();
      this.eat(";");
      return { t: "assert", cond, body: this.expr(), s: [s, this.end()] };
    }
    if (t.k === "if") {
      this.next();
      const cond = this.expr();
      this.eat("then");
      const th = this.expr();
      this.eat("else");
      return { t: "if", cond, then: th, else: this.expr(), s: [s, this.end()] };
    }
    // Lambdas: `x: …`, `x @ { … }: …`, `{ … }: …`, `{ … } @ x: …`
    if (t.k === "id" && (this.is(":", 1) || this.is("@", 1))) {
      const arg = this.next().v;
      let formals: Formal[] | undefined;
      let ellipsis = false;
      if (this.is("@")) { this.next(); ({ formals, ellipsis } = this.formals()); }
      this.eat(":");
      return { t: "lambda", arg, formals, ellipsis, body: this.expr(), s: [s, this.end()] };
    }
    if (t.k === "{" && this.looksLikeFormals()) {
      const { formals, ellipsis } = this.formals();
      let arg: string | undefined;
      if (this.is("@")) { this.next(); arg = this.eat("id").v; }
      this.eat(":");
      return { t: "lambda", arg, formals, ellipsis, body: this.expr(), s: [s, this.end()] };
    }
    return this.binary(0);
  }

  looksLikeFormals(): boolean {
    // `{` then `}` `:` / `}` `@`, or `id ,` / `id ?` / `id }` / `...`
    const a = this.peek(1), b = this.peek(2);
    if (a?.k === "}") return b?.k === ":" || b?.k === "@";
    if (a?.k === "...") return true;
    if (a?.k === "id") return b?.k === "," || b?.k === "?" || (b?.k === "}" && (this.peek(3)?.k === ":" || this.peek(3)?.k === "@"));
    return false;
  }

  formals() {
    this.eat("{");
    const formals: Formal[] = [];
    let ellipsis = false;
    while (!this.is("}")) {
      if (this.is("...")) { this.next(); ellipsis = true; }
      else {
        const name = this.eat("id").v;
        let def: Node | undefined;
        if (this.is("?")) { this.next(); def = this.expr(); }
        formals.push({ name, default: def });
      }
      if (this.is(",")) this.next();
    }
    this.eat("}");
    return { formals, ellipsis };
  }

  static PREC: Array<[string[], "l" | "r" | "n"]> = [
    [["->"], "r"],
    [["||"], "l"],
    [["&&"], "l"],
    [["==", "!="], "n"],
    [["<", ">", "<=", ">="], "n"],
    [["//"], "r"],
    // `!` sits here
    [["+", "-"], "l"],
    [["*", "/"], "l"],
    [["++"], "r"],
    // `?` and application are tighter
  ];

  binary(level: number): Node {
    if (level === 6 && this.is("!")) {
      const s = this.start();
      this.next();
      return { t: "not", e: this.binary(6), s: [s, this.end()] };
    }
    if (level >= Parser.PREC.length) return this.unary();
    const [ops, assoc] = Parser.PREC[level]!;
    const s = this.start();
    let l = this.binary(level + 1);
    while (this.peek() && ops.includes(this.peek()!.k)) {
      const op = this.next().k;
      const r = assoc === "r" ? this.binary(level) : this.binary(level + 1);
      l = { t: "op", op, l, r, s: [s, this.end()] };
      if (assoc === "r") break;
    }
    return l;
  }

  unary(): Node {
    const s = this.start();
    if (this.is("-")) { this.next(); return { t: "neg", e: this.unary(), s: [s, this.end()] }; }
    let e = this.app();
    while (this.is("?")) {
      this.next();
      e = { t: "has", e, path: this.attrPath(), s: [s, this.end()] };
    }
    return e;
  }

  app(): Node {
    const s = this.start();
    let f = this.select();
    while (this.startsAtom()) f = { t: "app", f, arg: this.select(), s: [s, this.end()] };
    return f;
  }

  startsAtom() {
    const k = this.peek()?.k;
    return k === "id" || k === "int" || k === "float" || k === "path" || k === "uri" || k === "strstart" || k === "(" || k === "[" || k === "{" || k === "rec" || (k === "let" && this.is("{", 1));
  }

  select(): Node {
    const s = this.start();
    let e = this.atom();
    if (this.is(".")) {
      this.next();
      const path = this.attrPath();
      let or: Node | undefined;
      if (this.is("id") && this.peek()!.v === "or") { this.next(); or = this.select(); }
      e = { t: "select", e, path, or, s: [s, this.end()] };
    }
    return e;
  }

  attrPath(): Key[] {
    const path: Key[] = [this.key()];
    while (this.is(".")) { this.next(); path.push(this.key()); }
    return path;
  }

  key(): Key {
    const t = this.peek()!;
    if (t.k === "id" || KEYWORDS.has(t.k)) { this.next(); return { static: t.v }; }
    if (t.k === "strstart") {
      const str = this.str();
      if (str.t === "str" && str.parts.every((p) => typeof p === "string")) return { static: str.parts.join("") };
      return { dynamic: str };
    }
    if (t.k === "${") { this.next(); const e = this.expr(); this.eat("}"); return { dynamic: e }; }
    throw new ParseError(`bad attribute name ${t.k} at ${t.s}`);
  }

  str(): Node {
    const s = this.start();
    this.eat("strstart");
    const parts: Array<string | Node> = [];
    while (!this.is("strend")) {
      if (this.is("strpart")) parts.push(this.next().v);
      else { this.eat("${"); parts.push(this.expr()); this.eat("}"); }
    }
    this.eat("strend");
    return { t: "str", parts, s: [s, this.end()] };
  }

  atom(): Node {
    const t = this.peek()!;
    const s = t.s;
    switch (t.k) {
      case "int": this.next(); return { t: "int", v: Number(t.v), s: [s, t.e] };
      case "float": this.next(); return { t: "float", v: Number(t.v), s: [s, t.e] };
      case "path": this.next(); return { t: "path", v: t.v, s: [s, t.e] };
      case "uri": this.next(); return { t: "str", parts: [t.v], s: [s, t.e] };
      case "id": this.next(); return { t: "id", v: t.v, s: [s, t.e] };
      case "strstart": return this.str();
      case "(": { this.next(); const e = this.expr(); this.eat(")"); return { t: "paren", e, s: [s, this.end()] }; }
      case "[": {
        this.next();
        const items: Node[] = [];
        while (!this.is("]")) items.push(this.select());
        this.eat("]");
        return { t: "list", items, s: [s, this.end()] };
      }
      case "rec": case "{": {
        const rec = t.k === "rec";
        if (rec) this.next();
        this.eat("{");
        const binds = this.binds("}");
        this.eat("}");
        return { t: "attrs", rec, binds, s: [s, this.end()] };
      }
      case "let": {
        // `let { … }` (legacy) — keep as a recursive attrset.
        this.next(); this.eat("{");
        const binds = this.binds("}");
        this.eat("}");
        return { t: "attrs", rec: true, binds, s: [s, this.end()] };
      }
    }
    throw new ParseError(`unexpected ${t.k} ${JSON.stringify(t.v)} at ${t.s}: ${this.src.slice(t.s, t.s + 60)}`);
  }

  binds(end: string): Bind[] {
    const binds: Bind[] = [];
    while (!this.is(end)) {
      const s = this.start();
      if (this.is("inherit")) {
        this.next();
        let from: Node | undefined;
        if (this.is("(")) { this.next(); from = this.expr(); this.eat(")"); }
        const names: string[] = [];
        while (!this.is(";")) {
          const k = this.key();
          if (!("static" in k)) throw new ParseError("dynamic inherit");
          names.push(k.static);
        }
        this.eat(";");
        binds.push({ t: "inherit", from, names, s: [s, this.end()] });
      } else {
        const path = this.attrPath();
        this.eat("=");
        const value = this.expr();
        this.eat(";");
        binds.push({ t: "bind", path, value, s: [s, this.end()] });
      }
    }
    return binds;
  }
}

/** The source text of a node (float markers resolved, see floats.ts). */
export const text = (src: string, n: { s: Span }) => unmarkFloats(src.slice(n.s[0], n.s[1]));
