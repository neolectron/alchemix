/**
 * The `.nix` content mapper makes module options real TypeScript types:
 * the project typechecks, and test/types/bad.ts fails with exactly the
 * mistakes it contains.
 */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { expect, test } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const tsc = (...args: string[]) =>
  spawnSync("node_modules/.bin/tsc", ["--runExternalCode", "--noEmit", "--pretty", "false", ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });

test("the stack and services typecheck against their .nix modules", () => {
  const r = tsc();
  expect(r.stdout + r.stderr).toBe("");
  expect(r.status).toBe(0);
});

test("wrong values for a module's options are type errors", () => {
  const r = tsc("-p", "test/types");
  expect(r.status).toBe(2);
  const errors = r.stdout.split("\n").filter((l) => l.startsWith("test/types/bad.ts("));
  expect(errors).toHaveLength(11);
  expect(errors[0]).toMatch(/bad\.ts\(10,\d+\): error TS2322: Type 'string' is not assignable to type 'number/);
  expect(errors[1]).toMatch(/bad\.ts\(13,\d+\): error TS2741: Property 'apiKeyFile' is missing/);
  expect(errors[2]).toMatch(/bad\.ts\(16,\d+\): error TS2353: .*'prot' does not exist/);
  // Module classes: home-manager on a machine, NixOS in a home.
  expect(errors[3]).toMatch(/bad\.ts\(24,\d+\): error TS2769/);
  expect(errors[4]).toMatch(/bad\.ts\(27,\d+\): error TS2769/);
  // Configs written in TypeScript, typed from nixpkgs and home-manager.
  expect(errors[5]).toMatch(/bad\.ts\(38,\d+\): error TS2551: Property 'ezaa' does not exist on type 'Pkgs'\. Did you mean 'eza'\?/);
  expect(errors[6]).toMatch(/bad\.ts\(41,\d+\): error TS2322: Type '"not-a-package"' is not assignable to type 'PackageName'/);
  expect(errors[7]).toMatch(/bad\.ts\(44,\d+\): error TS2820: Type '"emacsx"' .*Did you mean '"emacs"'\?/);
  expect(errors[8]).toMatch(/bad\.ts\(47,\d+\): error TS2322: Type 'string' is not assignable to type 'In<number>/);
  expect(errors[9]).toMatch(/bad\.ts\(50,\d+\): error TS2561: .*'tmuxx' does not exist/);
  expect(errors[10]).toMatch(/bad\.ts\(53,\d+\): error TS2339: Property 'nope' does not exist/);
});

test("without the content mapper, a .nix import does not typecheck", () => {
  const r = spawnSync("node_modules/.bin/tsc", ["--noEmit", "--pretty", "false"], { cwd: ROOT, encoding: "utf8" });
  expect(r.status).not.toBe(0);
  expect(r.stdout).toContain("--runExternalCode");
});
