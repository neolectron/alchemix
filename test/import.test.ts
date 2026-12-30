/**
 * `pnpm import`: every .nix file of a flake (flake.nix, hosts, modules,
 * packages) converted to TypeScript (features/<flake>/). Rendered back to
 * Nix and evaluated with the flake's own locked inputs, every configuration
 * of the flake must be bit-for-bit the same derivation as the original.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { typescriptFlake } from "../src/nix.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "generated", "flakes.lock.json"), "utf8"));
const NIX = ["--extra-experimental-features", "nix-command flakes"];
const KIND = {
  nixos: ["nixosConfigurations", "config.system.build.toplevel"],
  darwin: ["darwinConfigurations", "config.system.build.toplevel"],
  home: ["homeConfigurations", "activationPackage"],
} as const;

type Imported = {
  flake: ReturnType<typeof typescriptFlake>;
  coverage: { files: number; typed: number; modules: number; typedReads: number; refs: number; raw: number; typeErrors: number; undeclaredInputs: number };
};

/**
 * drvPaths of all configurations of `outputs`. A configuration that fails to
 * evaluate upstream (a build during evaluation…) gives its error, which must
 * then be the same too.
 */
const drvs = (flake: string, outputs: string) => {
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
const original = (flake: string) => drvs(flake, `builtins.getFlake ${JSON.stringify(lock[flake].url)}`);

/** Every release string (`stateVersion = "25.11"`, an option's default…) set to another release. */
const tweak = (files: Record<string, unknown>) => {
  const walk = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(walk)
      : typeof x === "object" && x !== null
        ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]))
        : typeof x === "string" && /^2\d\.(05|11)$/.test(x)
          ? "24.05"
          : x;
  return Object.fromEntries(Object.entries(files).map(([f, x]) => [f, walk(JSON.parse(JSON.stringify(x)))]));
};

for (const flake of ["nixfiles", "vincent", "astahmer", "christopher"]) {
  describe(`pnpm import ${flake}`, () => {
    test("every .nix file is TypeScript, none left as raw Nix", async () => {
      const { coverage }: Imported = await import(`../features/${flake}/index.ts`);
      const nixFiles = (fs.readdirSync(lock[flake].storePath, { recursive: true }) as string[]).filter(
        (f) => f.endsWith(".nix") && !f.split(path.sep).includes(".git"),
      );
      expect(coverage.files).toBe(nixFiles.length);
      expect(coverage.raw).toBe(0);
      expect(coverage.undeclaredInputs).toBe(0);
    });

    test("modules are typed by their class, and only real mistakes of the original fail to type-check", async () => {
      const { coverage }: Imported = await import(`../features/${flake}/index.ts`);
      expect(coverage.modules).toBeGreaterThan(40);
      expect(coverage.typedReads).toBeGreaterThan(0);
      // The project type-checks (test/types.test.ts); what didn't is marked
      // with a ts-expect-error comment: Christopher's darwin `sound` sets
      // `home.brews`, which nix-darwin doesn't have (no configuration uses it).
      const marks = (fs.readdirSync(path.join(ROOT, "features", flake), { recursive: true }) as string[])
        .filter((f) => f.endsWith(".ts"))
        .flatMap((f) => (fs.readFileSync(path.join(ROOT, "features", flake, f), "utf8").match(/@ts-expect-error found by pnpm import: .*/g) ?? []).map((m) => `${f}: ${m}`));
      expect(marks.length).toBe(coverage.typeErrors);
      if (flake === "christopher") {
        expect(marks).toHaveLength(1);
        expect(marks[0]).toMatch(/modules\/features\/sound\.ts: .*\{ home: \{ brews: string\[\]; \}; \}' is not assignable to type 'Module<Darwin>'/);
      } else expect(marks).toEqual([]);
    });

    test("every configuration is the same derivation as the flake's", async () => {
      const { flake: ts }: Imported = await import(`../features/${flake}/index.ts`);
      const before = original(flake);
      expect(Object.values(before).some((d) => d.endsWith(".drv")), JSON.stringify(before, null, 2)).toBe(true);
      expect(drvs(flake, ts.outputs.__nix)).toEqual(before);
    }, 1_800_000);

    test("and the TypeScript is what gets built: changing it changes the systems", async () => {
      const mod = await import(`../features/${flake}/index.ts`);
      const files: Record<string, unknown> = {};
      for (const f of fs.readFileSync(path.join(ROOT, "features", flake, "index.ts"), "utf8").matchAll(/^  ("[^"]+"): (f\d+),$/gm)) {
        files[JSON.parse(f[1]!)] = (await import(`../features/${flake}/${JSON.parse(f[1]!).replace(/\.nix$/, ".ts")}`)).default;
      }
      expect(Object.keys(files).length).toBe((mod as Imported).coverage.files);
      const before = original(flake);
      const after = drvs(flake, typescriptFlake(flake as never, tweak(files)).outputs.__nix);
      const changed = Object.keys(before).filter((k) => before[k]!.endsWith(".drv") && after[k] !== before[k]);
      expect(changed.length).toBeGreaterThan(0);
    }, 1_800_000);
  });
}
