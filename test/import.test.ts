/**
 * `pnpm import`: every feature of a flake-parts flake, converted to
 * TypeScript (features/<flake>/), must leave every configuration of the
 * flake bit-for-bit identical. The flake is re-evaluated with its
 * `flake.modules` definitions replaced by the TypeScript ones rendered back
 * to Nix (import/override.nix); hosts are not touched.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { type FeatureDef, flakePartsScope, renderDef, renderExpr } from "../src/nix.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "generated", "flakes.lock.json"), "utf8"));
const NIX = ["--extra-experimental-features", "nix-command flakes"];

type Imported = { features: Record<string, Record<string, { defs: ReadonlyArray<FeatureDef> }>>; skipped: string[] };

/** Renders the TypeScript features of `flake` to a Nix file of definitions. */
const renderFeatures = (flake: string, imported: Imported, tweak?: (d: FeatureDef, cls: string, name: string) => FeatureDef) => {
  const scope = flakePartsScope(flake as never);
  const tree = Object.fromEntries(
    Object.entries(imported.features).map(([cls, feats]) => [
      cls,
      Object.fromEntries(
        Object.entries(feats).map(([name, f]) => [name, f.defs.map((d) => renderDef(scope, tweak ? tweak(d, cls, name) : d))]),
      ),
    ]),
  );
  const file = path.join(ROOT, ".alchemix", "import", `${flake}${tweak ? "-tweaked" : ""}.nix`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderExpr(tree));
  return file;
};

const KIND = { nixos: ["nixosConfigurations", "config.system.build.toplevel"], darwin: ["darwinConfigurations", "config.system.build.toplevel"], home: ["homeConfigurations", "activationPackage"] } as const;

/**
 * drvPaths of all configurations, from the flake or from the override. A
 * configuration that fails to evaluate (some fail upstream: a 404, Git LFS,
 * a build during evaluation) gives its error, which must then match too.
 */
const drvs = (flake: string, features?: string) => {
  const outputs = features
    ? `import ${path.join(ROOT, "import", "override.nix")} { url = ${JSON.stringify(lock[flake].url)}; features = ${features}; }`
    : `builtins.getFlake ${JSON.stringify(lock[flake].url)}`;
  const out: Record<string, string> = {};
  for (const [k, [attr, o]] of Object.entries(KIND)) {
    for (const n of lock[flake][`${k}Configurations`] as string[]) {
      const r = spawnSync("nix-instantiate", [...NIX, "--eval", "--read-write-mode", "--json", "-E", `(${outputs}).${attr}.${JSON.stringify(n)}.${o}.drvPath`], {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 1 << 28,
      });
      out[`${k} ${n}`] = r.status === 0 ? JSON.parse(r.stdout) : `error: ${r.stderr.split("\n").filter((l) => /^\s*error:/.test(l)).at(-1)?.trim()}`;
    }
  }
  return out;
};

for (const flake of ["nixfiles", "vincent", "astahmer", "christopher"]) {
  describe(`pnpm import ${flake}`, () => {
    test("every feature was imported", async () => {
      const imported: Imported = await import(`../features/${flake}/index.ts`);
      expect(imported.skipped).toEqual([]);
    });

    test("with every feature in TypeScript, every configuration is the same derivation", async () => {
      const imported: Imported = await import(`../features/${flake}/index.ts`);
      const original = drvs(flake);
      const ours = drvs(flake, renderFeatures(flake, imported));
      expect(Object.values(original).some((d) => d.endsWith(".drv")), JSON.stringify(original, null, 2)).toBe(true);
      expect(ours).toEqual(original);
    }, 1_800_000);

    test("and the override is real: changing one TypeScript feature changes the system", async () => {
      const imported: Imported = await import(`../features/${flake}/index.ts`);
      // A feature a configuration that evaluates really uses.
      const [cls, name] = ({
        nixfiles: ["homeManager", "utility-apps"],
        vincent: ["homeManager", "work"],
        astahmer: ["homeManager", "terminal"],
        christopher: ["nixos", "terminal"],
      } as Record<string, [string, string]>)[flake]!;
      expect(imported.features[cls]?.[name]).toBeDefined();
      const tweaked = renderFeatures(flake, imported, (d, c, n) =>
        c === cls && n === name
          ? { ...d, body: (c === "homeManager" ? { home: { file: { "alchemix-probe": { text: "x" } } } } : { environment: { etc: { "alchemix-probe": { text: "x" } } } }) as never }
          : d,
      );
      const original = drvs(flake);
      const ours = drvs(flake, tweaked);
      expect(ours).not.toEqual(original);
    }, 1_800_000);
  });
}
