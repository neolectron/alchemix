/**
 * Any Nix config, as it is: each configuration of four real repositories
 * (NixOS, nix-darwin, standalone home-manager; flake-parts and plain flakes)
 * adopted as a Nix.Machine / Nix.Home evaluates to exactly the derivation
 * the flake itself builds. Nothing is built or deployed.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import { describe, expect, test } from "vitest";
import { homeDrvPath } from "../src/Home.ts";
import { machineDrvPath } from "../src/Machine.ts";
import { type ConfigurationKind, flakeConfiguration } from "../src/nix.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "generated", "flakes.lock.json"), "utf8"));

const configs: Array<[flake: string, kind: ConfigurationKind, name: string]> = [
  ["nixfiles", "nixos", "frostbit"],
  ["vincent", "nixos", "pc-fixe"],
  ["vincent", "darwin", "vincent-macbook-pro"],
  ["astahmer", "nixos", "workstation"],
  ["astahmer", "home", "cachyos"],
  ["astahmer", "home", "macbook"],
  ["christopher", "nixos", "nixstation"],
  ["christopher", "darwin", "macbook"],
  ["christopher", "darwin", "macbook-cookunity"],
  ["christopher", "darwin", "studio"],
];

/** What the flake itself evaluates to (`nix eval <flake>#…drvPath`). */
const flakeDrv = (flake: string, kind: ConfigurationKind, name: string) => {
  const attr = { nixos: "nixosConfigurations", darwin: "darwinConfigurations", home: "homeConfigurations" }[kind];
  const out = kind === "home" ? "activationPackage" : "config.system.build.toplevel";
  const r = spawnSync(
    "nix",
    ["--extra-experimental-features", "nix-command flakes", "eval", "--raw", `${lock[flake].url}#${attr}."${name}".${out}.drvPath`],
    { encoding: "utf8", maxBuffer: 1 << 26 },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

const ours = (flake: string, kind: ConfigurationKind, name: string, extra: object = {}) => {
  const adopt = flakeConfiguration(flake as never, kind, name as never);
  const id = `adopt-${flake}-${name}`;
  return Effect.runPromise(
    kind === "home"
      ? homeDrvPath(id, { user: "x", system: "x86_64-linux", adopt: adopt as never, ...extra })
      : machineDrvPath(id, { adopt: adopt as never, ...extra }),
  );
};

describe("adopting any flake's configuration", () => {
  for (const [flake, kind, name] of configs) {
    test(`${flake} ${kind} ${name}: same derivation as the flake`, async () => {
      let expected: string;
      try {
        expected = flakeDrv(flake, kind, name);
      } catch (e) {
        // Broken upstream (a 404, a build during evaluation): alchemix must
        // fail the same way, not invent a system.
        const cause = String(e).split("\n").filter((l) => /^\s*error:/.test(l)).at(-1)!.trim();
        await expect(ours(flake, kind, name)).rejects.toThrow(cause.replace(/^error:\s*/, "").slice(0, 80));
        return;
      }
      expect(await ours(flake, kind, name)).toBe(expected);
    }, 900_000);
  }

  test("services and packages still go on top (extendModules)", async () => {
    const plain = flakeDrv("christopher", "nixos", "nixstation");
    const extended = await ours("christopher", "nixos", "nixstation", { packages: ["hello"] });
    expect(extended).toMatch(/nixos-system-nixstation-.*\.drv$/);
    expect(extended).not.toBe(plain);
  }, 600_000);
});
