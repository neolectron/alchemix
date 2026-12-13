#!/usr/bin/env node
// TypeScript 7.1 content mapper for NixOS module files (.nix).
//
// Protocol (microsoft/typescript-go#4712): JSON-RPC 2.0 over stdio with LSP-style
// `Content-Length` framing. TypeScript sends initialize / openProject / transform /
// closeProject; we only answer.
//
// transform: evaluates the module's option declarations with
// `nix-instantiate --eval --json --strict options.nix` (lib.evalModules with
// <nixpkgs/lib>; `config` is never forced, so `pkgs` is a throwing stub), then emits
// a virtual .ts module whose default export carries the options as a TS type.
// Each emitted property name is span-mapped to the option's name in the .nix file.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, basename, join, resolve } from "node:path";

const OPTIONS_NIX = join(import.meta.dirname, "options.nix");
const SpanMapKind = { Verbatim: 0, Atom: 1, Alias: 2 };
// projectHandle -> { nixpkgs }: `options.nixpkgs` in tsconfig is a Nix file
// (relative to the tsconfig) that evaluates to a nixpkgs source tree.
const projects = new Map();

// ---------------------------------------------------------------- framing

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) return;
    const m = /^Content-Length:\s*(\d+)\s*$/im.exec(buffer.subarray(0, headerEnd).toString("ascii"));
    if (!m) throw new Error("Missing Content-Length header");
    const start = headerEnd + 4;
    const end = start + Number(m[1]);
    if (buffer.length < end) return;
    const payload = buffer.subarray(start, end).toString("utf8");
    buffer = buffer.subarray(end);
    handle(JSON.parse(payload));
  }
});

function send(msg) {
  const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
  process.stdout.write(payload);
}

function handle(req) {
  try {
    const p = req.params ?? {};
    switch (req.method) {
      case "initialize": {
        // We compute offsets on JS strings, i.e. UTF-16 code units.
        if (!p.positionEncodings?.includes("utf-16")) throw new Error("utf-16 positions required");
        return send({ id: req.id, result: { positionEncoding: "utf-16", diagnosticSource: "nix" } });
      }
      case "openProject":
        projects.set(p.projectHandle, {
          nixpkgs: p.options?.nixpkgs && resolve(dirname(p.configFileName), p.options.nixpkgs),
        });
        return send({ id: req.id, result: {} });
      case "transform":
        if (!projects.has(p.projectHandle)) throw new Error(`Project not opened: ${p.projectHandle}`);
        return send({ id: req.id, result: transform(p.fileName, p.content, projects.get(p.projectHandle)) });
      case "closeProject":
        projects.delete(p.projectHandle);
        return send({ id: req.id, result: null });
      default:
        return send({ id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
    }
  } catch (e) {
    send({ id: req.id ?? null, error: { code: -32603, message: String(e?.stack ?? e) } });
  }
}

// ---------------------------------------------------------------- nix eval

function evalOptions(fileName, content, project) {
  // CLI: content === file on disk -> evaluate the path (keeps declaration positions).
  // Editor with unsaved buffer: evaluate the buffer text as a Nix expression, with cwd set
  // to the file's directory so relative paths still resolve (positions are then unknown and
  // recovered by text search below).
  let onDisk;
  try { onDisk = readFileSync(fileName, "utf8"); } catch { onDisk = undefined; }
  const fileArg = onDisk === content ? fileName : content;
  const r = spawnSync(
    "nix-instantiate",
    [
      "--eval", "--json", "--strict", OPTIONS_NIX, "--arg", "file", fileArg,
      ...(project?.nixpkgs ? ["--arg", "nixpkgs", `import ${project.nixpkgs}`] : []),
    ],
    { cwd: dirname(fileName), encoding: "utf8", maxBuffer: 64 << 20 },
  );
  if (r.error) return { error: `failed to run nix-instantiate: ${r.error.message}` };
  if (r.status !== 0) return { error: r.stderr.trim() };
  return { tree: JSON.parse(r.stdout) };
}

// ---------------------------------------------------------------- TS generation

function tsType(t) {
  const n = t.name;
  if (n === "bool") return "boolean";
  if (/^(str|string|singleLineStr|nonEmptyStr|separatedString|lines|commas|envVar)$/.test(n)) return "string";
  if (n === "path" || n === "pathInStore" || n === "package") return "string";
  if (/int|Int|float|number|port/.test(n)) return "number";
  if (n === "enum") return t.values.length ? t.values.map((v) => JSON.stringify(v)).join(" | ") : "never";
  if (n === "listOf" || n === "nonEmptyListOf") return `Array<${tsType(t.elemType)}>`;
  if (n === "attrsOf" || n === "lazyAttrsOf") return `{ [name: string]: ${tsType(t.elemType)} }`;
  if (n === "nullOr") return `${tsType(t.elemType)} | null`;
  if (n === "either") return `${tsType(t.left)} | ${tsType(t.right)}`;
  if (n === "submodule") return objectType(t.options, "  ", null).text;
  return `unknown /* nix type: ${t.description} */`;
}

const isIdent = (s) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s);
const allOptional = (node) =>
  node.kind === "option" ? node.hasDefault : Object.values(node.children).every(allOptional);

// Emits `{ ... }` text; collects mappings (relative to the start of the returned text)
// for property names whose declaration position is known.
function objectType(children, indent, ctx) {
  let text = "{\n";
  const mappings = [];
  for (const [name, node] of Object.entries(children)) {
    if (node.kind === "unknown") continue;
    if (node.kind === "option" && node.description) {
      text += `${indent}/** ${node.description.replace(/\*\//g, "* /").replace(/\n/g, `\n${indent} * `)} */\n`;
    }
    text += indent;
    const key = isIdent(name) ? name : JSON.stringify(name);
    const orig = ctx && node.kind === "option" ? locate(ctx, name, node) : undefined;
    if (orig !== undefined) {
      const kind = key === name ? SpanMapKind.Verbatim : SpanMapKind.Atom;
      mappings.push([text.length, key.length, orig, name.length, kind]);
    }
    text += key + (allOptional(node) ? "?: " : ": ");
    if (node.kind === "option") {
      text += tsType(node.type);
    } else {
      const inner = objectType(node.children, indent + "  ", ctx);
      for (const m of inner.mappings) mappings.push([m[0] + text.length, ...m.slice(1)]);
      text += inner.text;
    }
    text += ";\n";
  }
  text += indent.slice(2) + "}";
  return { text, mappings };
}

// Offset of the option's attribute name in the original text.
function locate(ctx, name, node) {
  const pos = node.positions.find((p) => p.line != null && p.file === ctx.fileName);
  const re = new RegExp(`(?<![\\w'-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w'-])\\s*=`, "g");
  if (pos) {
    const lineStart = ctx.lineStarts[pos.line - 1] ?? 0;
    re.lastIndex = lineStart + pos.column - 1;
    const m = re.exec(ctx.content);
    if (m) return m.index;
  }
  re.lastIndex = 0;
  return re.exec(ctx.content)?.index; // fallback for unsaved buffers: first `name =`
}

function transform(fileName, content, project) {
  const header =
    `// Virtual TypeScript generated by nix-content-mapper from ${basename(fileName)}\n` +
    `// (option declarations evaluated with nix-instantiate + lib.evalModules)\n`;
  const res = evalOptions(fileName, content, project);
  if (res.error) {
    // Point at the innermost stack frame located in this file, if any.
    let start = 0;
    for (const m of res.error.matchAll(/at ([^\s:]+):(\d+):(\d+)/g)) {
      if (m[1] === fileName) start = (lineStartsOf(content)[Number(m[2]) - 1] ?? 0) + Number(m[3]) - 1;
    }
    // Keep only the final `error:` paragraph (the actual cause), not nix's trace.
    const cause = res.error.slice(res.error.lastIndexOf("error:")).split("\n")[0];
    const hint = /Did you mean [^\n]*/.exec(res.error)?.[0];
    return {
      text: header + "declare const module: unknown;\nexport default module;\n",
      extension: ".ts",
      diagnostics: [{ messageText: `nix evaluation failed: ${cause}${hint ? ` (${hint})` : ""}`, start, length: 1, code: 1 }],
    };
  }
  const ctx = { fileName, content, lineStarts: lineStartsOf(content) };
  let text = header + "export interface Options ";
  const obj = objectType(res.tree, "  ", ctx);
  const mappings = obj.mappings.map(([v, ...rest]) => [v + text.length, ...rest]);
  text += obj.text + "\n\n";
  text +=
    `declare const module: {\n` +
    `  readonly kind: "nixos-module";\n` +
    `  /** Absolute path, filled in at runtime by the .nix loader hook. */\n` +
    `  readonly fileName: string;\n` +
    `  /** Phantom: the module's option tree (input shape; options with defaults are optional). */\n` +
    `  readonly __options?: Options;\n` +
    `  /** Phantom: the module's \`_class\` (nixos, darwin, homeManager); never when it fits any. */\n` +
    `  readonly __class?: ${moduleClass(content)};\n` +
    `};\n` +
    `export default module;\n`;
  return { text, extension: ".ts", mappings };
}

// The module's declared `_class`, read from its text: Nix would only report it
// once the module is imported into an evaluation of the wrong class.
function moduleClass(content) {
  const m = /^\s*_class\s*=\s*"(nixos|darwin|homeManager)"\s*;/m.exec(content);
  return m ? JSON.stringify(m[1]) : "never";
}

function lineStartsOf(s) {
  const starts = [0];
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

// Debug helper: `node mapper.mjs --print file.nix` prints the virtual text.
if (process.argv[2] === "--print") {
  const f = process.argv[3];
  const out = transform(resolve(f), readFileSync(f, "utf8"), { nixpkgs: process.argv[4] && resolve(process.argv[4]) });
  console.log(out.text);
  console.error(JSON.stringify({ mappings: out.mappings, diagnostics: out.diagnostics }));
  process.exit(0);
}
