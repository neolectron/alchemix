/**
 * `pnpm import <flake>`: turns every `flake.modules.<class>.<name>` of a
 * locked flake-parts flake (gen/flakes.json) into TypeScript, under
 * features/<flake>/. Each file becomes one .ts file; features/<flake>/index.ts
 * assembles them like flake-parts does and reports coverage.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Converter, type Stats } from "./convert.ts";
import { markFloats } from "./floats.ts";
import { type Bind, type Node, parse, text } from "./parse.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const flakeName = process.argv[2];
if (!flakeName) throw new Error("usage: node import/importer.ts <flake input from gen/flakes.json>");
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "generated", "flakes.lock.json"), "utf8"));
const url = lock[flakeName]?.url;
if (!url) throw new Error(`${flakeName} is not a locked flake (gen/flakes.json, pnpm gen flakes)`);

const packages = new Set(
  [...fs.readFileSync(path.join(ROOT, "generated", "packages.ts"), "utf8").matchAll(/readonly ("?[^":\s]+"?): Package;/g)].map((m) =>
    m[1]!.replace(/^"|"$/g, ""),
  ),
);

const nix = (args: string[]) =>
  execFileSync("nix-instantiate", ["--extra-experimental-features", "nix-command flakes", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "pipe"],
  });

// Evaluation can reference a flake without copying it; the files are read here.
execFileSync("nix", ["--extra-experimental-features", "nix-command flakes", "flake", "prefetch", url], { stdio: "ignore" });

const info: {
  src: string;
  files: Array<{ file: string; path: string; features: Record<string, string[]> }>;
  order: Record<string, Record<string, string[]>>;
} = JSON.parse(
  nix(["--eval", "--read-write-mode", "--strict", "--json", "import/defs.nix", "--argstr", "url", url]),
);

const OUT = path.join(ROOT, "features", flakeName);
fs.rmSync(OUT, { recursive: true, force: true });

const unparen = (n: Node): Node => (n.t === "paren" ? unparen(n.e) : n);
const exportName = (cls: string, name: string) => `${cls}_${name.replace(/[^A-Za-z0-9_]/g, "_")}`;
/** `{ a, b ? x, ... }` / `x @ { … }` as written, from a lambda node. */
const formalsText = (src: string, n: Extract<Node, { t: "lambda" }>) =>
  src.slice(n.s[0], n.body.s[0]).trim().replace(/:$/, "").trim();

type Found = { value: Node; outer?: { formals: string; binds: Bind[] }; src: string };

/** Finds `flake.modules.<cls>.<name>` (or `config.flake…`) in a file's AST. */
const find = (src: string, top: Node, cls: string, name: string): Found | undefined => {
  let n = unparen(top);
  let outer: Found["outer"];
  if (n.t === "lambda") {
    outer = { formals: formalsText(src, n), binds: [] };
    n = unparen(n.body);
  }
  if (n.t === "let") {
    outer = { formals: outer?.formals ?? "{ ... }", binds: n.binds };
    if (!outer.formals) outer.formals = "{ ... }";
    n = unparen(n.body);
  }
  const walk = (x: Node, segs: string[]): Node | undefined => {
    x = unparen(x);
    if (segs.length === 0) return x;
    if (x.t !== "attrs" || x.rec) return;
    for (const b of x.binds) {
      if (b.t !== "bind") continue;
      const keys = b.path.map((k) => ("static" in k ? k.static : undefined));
      if (keys.some((k) => k === undefined)) continue;
      const k = keys as string[];
      if (k.every((s, i) => s === segs[i])) return walk(b.value, segs.slice(k.length));
    }
  };
  const value = walk(n, ["flake", "modules", cls, name]) ?? walk(n, ["config", "flake", "modules", cls, name]);
  return value && { value, outer, src };
};

/** `let` bindings as [name, ts] pairs; raw text when they can't be split. */
const letsCode = (conv: Converter, src: string, binds: Bind[], bound: Set<string>) => {
  if (binds.some((b) => b.t === "inherit" && !b.from)) {
    conv.stats.raw++;
    return JSON.stringify(binds.map((b) => printBind(conv, src, b)).join(" "));
  }
  const pairs: string[] = [];
  for (const b of binds) {
    if (b.t === "inherit") {
      for (const name of b.names) pairs.push(`[${JSON.stringify(name)}, raw(${JSON.stringify(`(${conv.print(b.from!)}).${name}`)})]`);
      continue;
    }
    const k = b.path.map((x) => ("static" in x ? x.static : undefined));
    if (k.length !== 1 || !k[0]) {
      conv.stats.raw++;
      return JSON.stringify(binds.map((x) => printBind(conv, src, x)).join(" "));
    }
    pairs.push(`[${JSON.stringify(k[0])}, ${conv.conv(b.value, bound)}]`);
  }
  return `[${pairs.join(", ")}]`;
};

/** A binding as Nix source, its value printed with interpolations rebuilt. */
const printBind = (conv: Converter, src: string, b: Bind) =>
  b.t === "inherit"
    ? text(src, b)
    : `${text(src, { s: [b.s[0], b.value.s[0]] })}${conv.print(b.value)};`;

const letNames = (binds: Bind[]) => binds.flatMap((b) => (b.t === "inherit" ? b.names : b.path.length === 1 && "static" in b.path[0]! ? [b.path[0].static] : []));
const formalNames = (n?: Extract<Node, { t: "lambda" }>) => [...(n?.formals?.map((f) => f.name) ?? []), ...(n?.arg ? [n.arg] : [])];

const total: Stats = { typed: 0, raw: 0, rawChars: 0 };
const features = new Map<string, { cls: string; name: string; defs: string[]; ok: boolean }>();
const failures: string[] = [];
const fileStats: Array<{ file: string } & Stats> = [];

for (const f of info.files) {
  // Floats are marked first (floats.ts); parsing from the file's directory
  // keeps relative paths as they were.
  const src = execFileSync(
    "nix-instantiate",
    ["--parse", "--expr", markFloats(fs.readFileSync(f.path, "utf8"))],
    { cwd: path.dirname(f.path), encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] },
  );
  let top: Node;
  try {
    top = parse(src);
  } catch (e) {
    failures.push(`${f.file}: parse error ${String(e).slice(0, 120)}`);
    for (const [cls, names] of Object.entries(f.features)) for (const n of names) features.set(`${cls}.${n}`, { cls, name: n, defs: [], ok: false });
    continue;
  }
  const conv = new Converter(src, packages);
  conv.used.add("def");
  const exports: string[] = [];
  for (const [cls, names] of Object.entries(f.features)) {
    for (const name of names) {
      const key = `${cls}.${name}`;
      const feat = features.get(key) ?? { cls, name, defs: [], ok: true };
      features.set(key, feat);
      const found = find(src, top, cls, name);
      if (!found) {
        feat.ok = false;
        failures.push(`${f.file}: ${key} not found in a form the importer reads`);
        continue;
      }
      const topLambda = unparen(top).t === "lambda" ? (unparen(top) as Extract<Node, { t: "lambda" }>) : undefined;
      const outerBound = new Set([...formalNames(topLambda), ...letNames(found.outer?.binds ?? [])]);
      let value = unparen(found.value);
      let formals: string | undefined;
      let inner: Bind[] = [];
      const bound = new Set(outerBound);
      if (value.t === "lambda") {
        formals = formalsText(src, value);
        formalNames(value).forEach((x) => bound.add(x));
        value = unparen(value.body);
      }
      if (value.t === "let") {
        inner = value.binds;
        letNames(inner).forEach((x) => bound.add(x));
        value = unparen(value.body);
      }
      const parts = [`file: ${JSON.stringify(f.file)}`];
      if (found.outer) {
        const ol = found.outer.binds.length ? `, let: ${letsCode(conv, src, found.outer.binds, outerBound)}` : "";
        parts.push(`outer: { formals: ${JSON.stringify(found.outer.formals)}${ol} }`);
      }
      if (formals) parts.push(`formals: ${JSON.stringify(formals)}`);
      if (inner.length) parts.push(`let: ${letsCode(conv, src, inner, bound)}`);
      parts.push(`body: ${conv.conv(value, bound)}`);
      const id = exportName(cls, name);
      exports.push(`export const ${id} = def({\n  ${parts.join(",\n  ")},\n});\n`);
      feat.defs.push(`${JSON.stringify(f.file)}:${id}`);
    }
  }
  if (exports.length === 0) continue;
  const out = path.join(OUT, f.file.replace(/\.nix$/, ".ts"));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const rel = path.relative(path.dirname(out), path.join(ROOT, "src", "nix.ts"));
  fs.writeFileSync(
    out,
    `// Generated by \`pnpm import ${flakeName}\` from ${f.file}. Edit freely: it is yours now.\n` +
      `import { ${[...conv.used].sort().join(", ")} } from "${rel.startsWith(".") ? rel : `./${rel}`}";\n\n` +
      exports.join("\n"),
  );
  for (const k of ["typed", "raw", "rawChars"] as const) total[k] += conv.stats[k];
  fileStats.push({ file: f.file, ...conv.stats });
}

// index.ts: features in flake-parts' definition order.
const fileIds = new Map<string, string>();
let index = `// Generated by \`pnpm import ${flakeName}\`. Every feature of ${flakeName}, in TypeScript.\n`;
index += `import { feature, flakePartsScope } from "../../src/nix.ts";\n`;
for (const f of info.files) {
  const ts = path.join(OUT, f.file.replace(/\.nix$/, ".ts"));
  if (!fs.existsSync(ts)) continue;
  const id = `f${fileIds.size}`;
  fileIds.set(f.file, id);
  index += `import * as ${id} from "./${f.file.replace(/\.nix$/, ".ts")}";\n`;
}
index += `\nconst scope = flakePartsScope(${JSON.stringify(flakeName)});\n\nexport const features = {\n`;
for (const cls of ["nixos", "homeManager", "darwin"]) {
  index += `  ${cls}: {\n`;
  for (const feat of features.values()) {
    if (feat.cls !== cls || !feat.ok) continue;
    // In the order flake-parts merges them (it decides list order).
    const order = info.order[cls]?.[feat.name] ?? [];
    const rank = (d: string) => order.indexOf(d.slice(1, d.indexOf('"', 1)));
    const defs = [...feat.defs].sort((a, b) => rank(a) - rank(b)).map((d) => {
      const [file, id] = [d.slice(1, d.indexOf('"', 1)), d.slice(d.lastIndexOf(":") + 1)];
      return `${fileIds.get(file)}.${id}`;
    });
    index += `    ${JSON.stringify(feat.name)}: feature(scope, ${JSON.stringify(cls)}, ${JSON.stringify(feat.name)}, [${defs.join(", ")}]),\n`;
  }
  index += `  },\n`;
}
index += `};\n\n/** Features the importer could not read (they stay the flake's own). */\nexport const skipped: string[] = ${JSON.stringify(failures, null, 2)};\n`;
index += `\n/** Values with a TypeScript form vs kept as raw Nix. */\nexport const coverage = ${JSON.stringify(total)};\n`;
fs.writeFileSync(path.join(OUT, "index.ts"), index);

const ok = [...features.values()].filter((f) => f.ok).length;
console.log(
  `${flakeName}: ${ok}/${features.size} features imported from ${fileStats.length} files; ` +
    `${total.typed} typed values, ${total.raw} raw (${total.rawChars} chars of raw Nix)`,
);
for (const fl of failures) console.log(`  skipped: ${fl}`);
