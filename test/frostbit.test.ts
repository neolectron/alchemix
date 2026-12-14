/**
 * Port check: hosts/frostbit.ts (TypeScript) must evaluate to exactly the
 * system neolectron/nixfiles' `nixosConfigurations.frostbit` builds, at the
 * revision locked in generated/flakes.lock.json. Same derivation means the
 * same system, bit for bit. Nothing is built or deployed.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import { expect, test } from "vitest";
import { frostbit, ported } from "../hosts/frostbit.ts";
import { machineDrvPath } from "../src/Machine.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "generated", "flakes.lock.json"), "utf8"));

let flakeDrv: string | undefined;
const flakeFrostbit = () => {
  if (flakeDrv) return flakeDrv;
  const flake = spawnSync(
    "nix",
    [
      "--extra-experimental-features", "nix-command flakes",
      "eval", "--raw",
      `${lock.nixfiles.url}#nixosConfigurations.frostbit.config.system.build.toplevel.drvPath`,
    ],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 },
  );
  if (flake.status !== 0) throw new Error(flake.stderr);
  return (flakeDrv = flake.stdout.trim());
};

test("frostbit's host composition in TypeScript builds exactly the flake's frostbit", async () => {
  const ours = await Effect.runPromise(machineDrvPath("frostbit", frostbit({})));
  expect(ours).toMatch(/nixos-system-frostbit-.*\.drv$/);
  expect(ours).toBe(flakeFrostbit());
}, 600_000);

test("with all of its features in TypeScript (pnpm import), still the same system", async () => {
  expect(Object.values(ported).filter((p) => p.nixos || p.homeManager)).toHaveLength(Object.keys(ported).length);
  const ours = await Effect.runPromise(machineDrvPath("frostbit-ported", frostbit(ported)));
  expect(ours).toBe(flakeFrostbit());
}, 600_000);
