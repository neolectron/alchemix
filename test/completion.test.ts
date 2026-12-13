/**
 * Editor completion, for real: starts the TypeScript 7.1 language server
 * (`tsc --lsp --stdio`), opens test/types/complete.ts and asks for
 * completions where a user would press Ctrl+Space.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const FILE = path.join(ROOT, "test", "types", "complete.ts");
const URI = pathToFileURL(FILE).href;
const TEXT = fs.readFileSync(FILE, "utf8");

const server = spawn(path.join(ROOT, "node_modules/.bin/tsc"), ["--lsp", "--stdio"], { cwd: ROOT });
let buffer = Buffer.alloc(0);
let nextId = 1;
const pending = new Map<number, (r: unknown) => void>();
server.stdout.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())![1]);
    if (buffer.length < end + 4 + len) return;
    const msg = JSON.parse(buffer.subarray(end + 4, end + 4 + len).toString());
    buffer = buffer.subarray(end + 4 + len);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)!(msg.result ?? msg.error);
      pending.delete(msg.id);
    } else if (msg.id !== undefined && msg.method) {
      send({ id: msg.id, result: null }); // server -> client requests (configuration…)
    }
  }
});
const send = (msg: object) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  server.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  server.stdin.write(body);
};
const request = (method: string, params: unknown) =>
  new Promise<any>((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send({ id, method, params });
  });

/** Completion labels at the end of `marker`'s first occurrence (+ `offset`). */
const complete = async (marker: string, offset = 0) => {
  const at = TEXT.indexOf(marker) + marker.length + offset;
  const before = TEXT.slice(0, at).split("\n");
  const r = await request("textDocument/completion", {
    textDocument: { uri: URI },
    position: { line: before.length - 1, character: before.at(-1)!.length },
  });
  return ((Array.isArray(r) ? r : r?.items) ?? []).map((i: { label: string }) => i.label.replace(/\?$/, "")) as string[];
};

beforeAll(async () => {
  await request("initialize", { processId: process.pid, rootUri: pathToFileURL(ROOT).href, capabilities: {} });
  send({ method: "initialized", params: {} });
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: URI, languageId: "typescript", version: 1, text: TEXT } } });
}, 60_000);

afterAll(() => server.kill());

test("`pkgs.` completes every nixpkgs package", async () => {
  const labels = await complete("pkgs.");
  expect(labels.length).toBeGreaterThan(25_000);
  expect(labels).toEqual(expect.arrayContaining(["eza", "ghostty", "ripgrep", "tmux", "python3Packages"]));
}, 60_000);

test("inside `programs.tmux` it completes home-manager's tmux options", async () => {
  const labels = await complete("tmux: {", 0);
  expect(labels).toEqual(expect.arrayContaining(["enable", "keyMode", "historyLimit", "plugins", "extraConfig"]));
  expect(labels).not.toContain("systemPackages");
}, 60_000);

test("inside an enum string it completes the allowed values", async () => {
  const labels = await complete('keyMode: "', 0);
  expect(labels.sort()).toEqual(["emacs", "vi"]);
}, 60_000);

test("hovering a package shows its nixpkgs description and version", async () => {
  const at = TEXT.indexOf("pkgs.eza") + "pkgs.e".length;
  const before = TEXT.slice(0, at).split("\n");
  const r = await request("textDocument/hover", {
    textDocument: { uri: URI },
    position: { line: before.length - 1, character: before.at(-1)!.length },
  });
  const text = JSON.stringify(r?.contents ?? r);
  expect(text).toContain("Modern, maintained replacement for ls");
  expect(text).toMatch(/version \d+\.\d+/);
}, 60_000);
