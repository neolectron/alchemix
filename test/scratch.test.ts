/**
 * A system written from scratch in TypeScript (examples/workstation.ts): no
 * .nix file, no import, option types from the pinned nixpkgs / home-manager
 * and from the locked flakes' own modules (niri), never from a config.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import * as Effect from "effect/Effect";
import { expect, test } from "vitest";
import { workstation } from "../examples/workstation.ts";
import { machineDrvPath } from "../src/Machine.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

test("niri's option types come from the niri flake's own modules, no configuration involved", () => {
  const niri = JSON.parse(gunzipSync(fs.readFileSync(path.join(ROOT, "generated", "flake-options", "niri.json.gz"))).toString("utf8"));
  expect(niri.sources.join(" ")).not.toMatch(/nixos |darwin |home /); // only "n/m exported modules"
  expect(Object.keys(niri.trees.home.programs.g.niri.g)).toEqual(expect.arrayContaining(["settings", "finalConfig"]));
  expect(fs.readFileSync(path.join(ROOT, "generated", "options.ts"), "utf8")).toContain('"prefer-no-csd"?');
});

test("the TypeScript-only workstation evaluates to a NixOS system, with the values written", async () => {
  const drv = await Effect.runPromise(machineDrvPath("workstation", workstation));
  expect(drv).toMatch(/nixos-system-workstation-.*\.drv$/);
  // Read the evaluated options back from the same rendered modules.
  const r = spawnSync(
    "nix-instantiate",
    [
      "--eval", "--strict", "--json", "-E",
      `import ./nix/nixos.nix { system = "x86_64-linux"; modules = [ ./.alchemix/plan/workstation/_config.nix ];
        select = c: let a = c.home-manager.users.alice; in {
          etc = c.environment.etc."workstation/hostname".text;
          hello = a.xdg.configFile."hello.txt".text;
          git = a.programs.git.enable;
          kdl = a.programs.niri.finalConfig;
          systemd = c.boot.loader.systemd-boot.enable;
        }; }`,
    ],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 },
  );
  expect(r.status, r.stderr).toBe(0);
  const v = JSON.parse(r.stdout);
  expect(v.etc).toBe("workstation runs niri"); // `config.networking.hostName`, read typed
  expect(v.hello).toBe("home is /home/alice"); // `config.home.homeDirectory`
  expect(v.git).toBe(true); // mkIf(config.xdg.enable, …)
  expect(v.kdl).toMatch(/layout "fr"/); // niri's settings, typed from the niri flake
  expect(v.kdl).toMatch(/^prefer-no-csd$/m);
  expect(v.systemd).toBe(true);
}, 600_000);

test("typed modules catch wrong options and values (niri's, home-manager's, NixOS's), reads, packages, module classes", () => {
  const r = spawnSync("node_modules/.bin/tsc", ["--runExternalCode", "--noEmit", "--pretty", "false", "-p", "test/types"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const errors = r.stdout.split("\n").filter((l) => l.startsWith("test/types/typed-bad.ts("));
  expect(errors).toHaveLength(8);
  expect(errors[0]).toMatch(/\(7,\d+\): error TS2561: .*'settigs' does not exist/);
  expect(errors[1]).toMatch(/\(9,\d+\): error TS2551: Property 'homeDirectorz' does not exist/);
  expect(errors[2]).toMatch(/\(11,\d+\): error TS2322: Type 'NixExpr<string>' is not assignable to type 'In<boolean>/);
  expect(errors[3]).toMatch(/\(13,\d+\): error TS2551: Property 'ghosttyy' does not exist on type 'Pkgs'\. Did you mean 'ghostty'\?/);
  expect(errors[4]).toMatch(/\(18,\d+\): error TS2345: Argument of type '"yes"' is not assignable to parameter of type 'In<boolean>/);
  expect(errors[5]).toMatch(/\(20,\d+\): error TS2561: .*'enabel' does not exist/);
  expect(errors[6]).toMatch(/\(25,\d+\): error TS2345: Argument of type '"vim"' is not assignable/);
  expect(errors[7]).toMatch(/\(29,\d+\): error TS2322: Type 'ClassModule<"homeManager">' is not assignable to type 'ClassModule<"nixos">'/);
});
