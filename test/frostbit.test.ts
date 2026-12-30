/**
 * neolectron/nixfiles in TypeScript (features/nixfiles/, `pnpm run import
 * nixfiles`), deployed as a Nix.Machine: frostbit evaluates to exactly the
 * system `nixosConfigurations.frostbit` builds, the one running on frostbit.
 * Nothing is built or deployed.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import { expect, test } from "vitest";
import { flake } from "../features/nixfiles/index.ts";
import { machineDrvPath } from "../src/Machine.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "generated", "flakes.lock.json"), "utf8"));

test("frostbit, all TypeScript, as a Nix.Machine: the flake's frostbit", async () => {
  const r = spawnSync(
    "nix",
    ["--extra-experimental-features", "nix-command flakes", "eval", "--raw", `${lock.nixfiles.url}#nixosConfigurations.frostbit.config.system.build.toplevel.drvPath`],
    { encoding: "utf8", maxBuffer: 1 << 26 },
  );
  expect(r.status, r.stderr).toBe(0);
  const ours = await Effect.runPromise(machineDrvPath("frostbit", { adopt: flake.configuration("nixos", "frostbit") }));
  expect(ours).toMatch(/nixos-system-frostbit-.*\.drv$/);
  expect(ours).toBe(r.stdout.trim());
}, 900_000);
