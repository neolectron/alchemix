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
  const errors = r.stdout.trim().split("\n");
  expect(errors).toHaveLength(3);
  expect(errors[0]).toMatch(/bad\.ts\(7,\d+\): error TS2322: Type 'string' is not assignable to type 'number/);
  expect(errors[1]).toMatch(/bad\.ts\(10,\d+\): error TS2741: Property 'apiKeyFile' is missing/);
  expect(errors[2]).toMatch(/bad\.ts\(13,\d+\): error TS2353: .*'prot' does not exist/);
});

test("without the content mapper, a .nix import does not typecheck", () => {
  const r = spawnSync("node_modules/.bin/tsc", ["--noEmit", "--pretty", "false"], { cwd: ROOT, encoding: "utf8" });
  expect(r.status).not.toBe(0);
  expect(r.stdout).toContain("--runExternalCode");
});
