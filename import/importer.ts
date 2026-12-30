/**
 * `pnpm import <flake>`: every `.nix` file of a locked flake (gen/flakes.json)
 * becomes a TypeScript file under features/<flake>/, flake.nix and hosts
 * included, whatever the layout (flake-parts or not). features/<flake>/index.ts
 * puts them back together as a flake (`typescriptFlake`) whose configurations
 * can be deployed with Nix.Machine / Nix.Home.
 *
 * Paths: a `.nix` file, or a directory of modules, stays a relative path
 * (it is TypeScript too, rendered next to it); anything else (assets,
 * package sources, `src = ./.`) is read from the flake's locked source.
 */
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Cls, classify, type Sites } from "./classify.ts";
import { Converter, type Shape, type Stats } from "./convert.ts";
import { markFloats } from "./floats.ts";
import { type Node, parse } from "./parse.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const flakeName = process.argv[2];
if (!flakeName) throw new Error("usage: node import/importer.ts <flake input from gen/flakes.json>");
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "generated", "flakes.lock.json"), "utf8"));
const src: string | undefined = lock[flakeName]?.storePath;
if (!src) throw new Error(`${flakeName} is not a locked flake (gen/flakes.json, pnpm gen flakes)`);
execFileSync("nix", ["--extra-experimental-features", "nix-command flakes", "flake", "prefetch", lock[flakeName].url], { stdio: "ignore" });

const packages = new Set(
  [...fs.readFileSync(path.join(ROOT, "generated", "packages.ts"), "utf8").matchAll(/readonly ("?[^":\s]+"?): Package;/g)].map((m) =>
    m[1]!.replace(/^"|"$/g, ""),
  ),
);

const files = (fs.readdirSync(src, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".nix") && !f.split(path.sep).includes(".git") && fs.statSync(path.join(src, f)).isFile())
  .sort();
const hasNix = (dir: string) => files.some((f) => f.startsWith(`${dir}/`) || dir === "");

const OUT = path.join(ROOT, "features", flakeName);
fs.rmSync(OUT, { recursive: true, force: true });

const total: Stats = { typed: 0, modules: 0, typedReads: 0, refs: 0, raw: 0, rawChars: 0 };
const rawKinds: Record<string, number> = {};
const tsOf = (rel: string) => rel.replace(/\.nix$/, ".ts");

// Pass 1: parse every file. Floats are marked first (floats.ts); parsing
// from the file's directory keeps relative paths as they were.
const asts = new Map<string, { parsed: string; top: Node }>();
for (const rel of files) {
  const file = path.join(src, rel);
  const parsed = execFileSync("nix-instantiate", ["--parse", "--expr", markFloats(fs.readFileSync(file, "utf8"))], {
    cwd: path.dirname(file),
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "pipe"],
  });
  asts.set(rel, { parsed, top: parse(parsed) });
}

// `inputs.x` (or `inherit (inputs) x`) where the flake has no input `x`:
// Nix only notices when something evaluates that file, which may be never.
const lockFile = path.join(src, "flake.lock");
const declaredInputs = new Set(["self", ...(fs.existsSync(lockFile) ? Object.keys(JSON.parse(fs.readFileSync(lockFile, "utf8")).nodes.root.inputs ?? {}) : [])]);
const undeclared: string[] = [];
const isInputs = (n: Node | undefined): boolean => (n?.t === "paren" ? isInputs(n.e) : n?.t === "id" && n.v === "inputs");
const inputsUsed = (n: unknown, used: Set<string>): Set<string> => {
  if (Array.isArray(n)) for (const x of n) inputsUsed(x, used);
  else if (typeof n === "object" && n !== null) {
    if ("t" in n && n.t === "select" && "e" in n && "path" in n && !("or" in n && n.or)) {
      const { e, path: keys } = n as { e: Node; path: Array<{ static?: string }> };
      if (isInputs(e) && keys[0]?.static) used.add(keys[0].static);
    }
    if ("t" in n && n.t === "inherit" && "from" in n && "names" in n) {
      const { from, names } = n as { from?: Node; names: string[] };
      if (isInputs(from)) for (const name of names) used.add(name);
    }
    for (const x of Object.values(n)) inputsUsed(x, used);
  }
  return used;
};
if (fs.existsSync(lockFile))
  for (const [rel, { top }] of asts)
    for (const name of [...inputsUsed(top, new Set())].sort())
      if (!declaredInputs.has(name)) undeclared.push(`${rel}: inputs.${name}`);

// Pass 2: which modules are of which class (classify.ts). A file used as a
// module of one class is typed as such; used as two, it stays untyped.
const fileClass = new Map<string, Cls | null>();
const relOf = (abs: string) => {
  if (!abs.startsWith(`${src}/`)) return;
  let r = abs.slice(src.length + 1);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) r = `${r}/default.nix`;
  return files.includes(r) ? r : undefined;
};
const sitesOf = new Map<string, Sites>();
for (let changed = true; changed; ) {
  changed = false;
  for (const rel of files) {
    const own = fileClass.get(rel);
    const sites = classify(asts.get(rel)!.top, own ?? undefined);
    sitesOf.set(rel, sites);
    for (const [abs, cls] of sites.files) {
      const r = relOf(abs);
      if (!r) continue;
      const before = fileClass.get(r);
      const next = before === undefined ? cls : before === cls ? cls : null;
      if (next !== before) {
        fileClass.set(r, next);
        changed = true;
      }
    }
  }
}

// Option names per class, for typed `config.x.y` reads (generated/options.ts's).
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
const shapes: Record<Cls, Shape> = {
  nixos: readJson(path.join(ROOT, "generated", "shape", "nixos.json")),
  homeManager: readJson(path.join(ROOT, "generated", "shape", "home.json")),
  darwin: readJson(path.join(ROOT, "generated", "shape", "darwin.json")),
};

// Pass 3: convert.
for (const rel of files) {
  const { parsed, top } = asts.get(rel)!;
  const conv = new Converter(parsed, packages);
  conv.sites = sitesOf.get(rel)!.modules;
  conv.shapes = shapes;
  let usesSource = false;
  conv.pathCode = (abs, inSrc) => {
    if (abs !== src && !abs.startsWith(`${src}/`)) return conv.call("path", [JSON.stringify(abs)]);
    const target = abs.slice(src.length + 1);
    const isDir = fs.existsSync(abs) && fs.statSync(abs).isDirectory();
    const tsSide = isDir ? hasNix(target) && !inSrc : target.endsWith(".nix") && files.includes(target);
    if (!tsSide) {
      usesSource = true;
      return `source(${JSON.stringify(target)})`;
    }
    let r = path.posix.relative(path.posix.dirname(rel), target) || ".";
    if (!r.startsWith("..")) r = `./${r}`;
    if (!/^(\.{1,2}\/)+[A-Za-z0-9._+\/-]*$/.test(r) || r.endsWith("/")) {
      usesSource = true;
      return `source(${JSON.stringify(target)})`;
    }
    return conv.call("path", [JSON.stringify(r === "." ? "./." : r)]);
  };
  const body = conv.conv(top, new Set());
  const out = path.join(OUT, tsOf(rel));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  let nixTs = path.relative(path.dirname(out), path.join(ROOT, "src", "nix.ts"));
  if (!nixTs.startsWith(".")) nixTs = `./${nixTs}`;
  if (usesSource) conv.used.add("flakeSource");
  if (conv.usesModule) conv.used.add("module");
  fs.writeFileSync(
    out,
    `// Generated by \`pnpm import ${flakeName}\` from ${rel}. Edit freely: it is yours now.\n` +
      (conv.used.size ? `import { ${[...conv.used].sort().join(", ")} } from "${nixTs}";\n` : "") +
      "\n" +
      (usesSource ? `/** Files of the flake that are not Nix (assets, package sources). */\nconst source = flakeSource(${JSON.stringify(flakeName)});\n\n` : "") +
      `export default ${body};\n`,
  );
  for (const k of Object.keys(total) as Array<keyof Stats>) total[k] += conv.stats[k];
  for (const [k, n] of Object.entries(conv.rawKinds)) rawKinds[k] = (rawKinds[k] ?? 0) + n;
}

// Formatted, so the TypeScript reads like code someone wrote.
execFileSync(path.join(ROOT, "node_modules", ".bin", "biome"), ["format", "--write", "--line-width=110", "--indent-style=space", OUT], { stdio: "ignore" });

// Type-check the result. What still fails is a real mistake in the Nix
// (an option that doesn't exist, a wrong type) that Nix never noticed because
// nothing evaluates that module. It is marked `@ts-expect-error` with the
// message, and reported: fix it and TypeScript asks to remove the mark.
const tsc = spawnSync(path.join(ROOT, "node_modules", ".bin", "tsc"), ["--runExternalCode", "--noEmit", "--pretty", "false"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 1 << 28,
});
const findings: string[] = [];
const marks = new Map<string, Map<number, string>>();
for (const m of tsc.stdout.matchAll(/^(features\/[^(]+)\((\d+),\d+\): error (TS\d+: .*)$/gm)) {
  const file = path.join(ROOT, m[1]!);
  if (!file.startsWith(`${OUT}/`)) continue;
  const lines = marks.get(file) ?? new Map<number, string>();
  marks.set(file, lines);
  if (!lines.has(Number(m[2]))) lines.set(Number(m[2]), m[3]!);
}
for (const [file, lines] of marks) {
  const text = fs.readFileSync(file, "utf8").split("\n");
  for (const [line, msg] of [...lines].sort((a, b) => b[0] - a[0])) {
    const indent = text[line - 1]!.match(/^\s*/)![0];
    const short = msg.replace(/\s+/g, " ").slice(0, 300);
    text.splice(line - 1, 0, `${indent}// @ts-expect-error found by pnpm import: ${short}`);
    findings.push(`${path.relative(ROOT, file)}:${line}: ${short}`);
  }
  fs.writeFileSync(file, text.join("\n"));
}

let index = `// Generated by \`pnpm import ${flakeName}\`: ${flakeName} as TypeScript, one file per .nix file.\n`;
index += `import { typescriptFlake } from "../../src/nix.ts";\n`;
files.forEach((rel, i) => (index += `import f${i} from "./${tsOf(rel)}";\n`));
index += `\nexport const flake = typescriptFlake(${JSON.stringify(flakeName)}, {\n`;
files.forEach((rel, i) => (index += `  ${JSON.stringify(rel)}: f${i},\n`));
index += `});\n\n/** Values with a TypeScript form, references to Nix variables, and what is left as raw Nix. */\nexport const coverage = ${JSON.stringify({ files: files.length, ...total, typeErrors: findings.length, undeclaredInputs: undeclared.length })};\n`;
fs.writeFileSync(path.join(OUT, "index.ts"), index);

console.log(
  `${flakeName}: ${files.length} .nix files; ${total.modules} typed modules (${[...fileClass.values()].filter(Boolean).length} whole files), ` +
    `${total.typedReads} typed config reads; ${total.typed} typed values, ${total.refs} untyped variable references, ` +
    `${total.raw} raw (${total.rawChars} chars of raw Nix)`,
);
for (const f of findings) console.log(`  type error in the original Nix: ${f}`);
for (const u of undeclared) console.log(`  input the flake does not declare: ${u}`);
if (process.env.RAW_KINDS) console.log(JSON.stringify(Object.entries(rawKinds).sort((a, b) => b[1] - a[1])));
