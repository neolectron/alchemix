import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Input } from "alchemy/Input";
import type { Output } from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { run } from "./exec.ts";
import { renderModule } from "./nix.ts";
import { exec, ROOT, shellQuote, type Target } from "./target.ts";

/** The module systems alchemix deploys: NixOS, nix-darwin, home-manager. */
export type ModuleClass = "nixos" | "darwin" | "homeManager";

/**
 * A `.nix` module as imported from TypeScript (see nix-content-mapper and
 * src/register.mjs). `O` is its option tree. `C` is the module's `_class`,
 * or `never` for a module that declares none and fits any system.
 */
export interface NixModule<O, C extends ModuleClass = never> {
  readonly kind: "nixos-module";
  readonly fileName: string;
  readonly __options?: O;
  readonly __class?: C;
}

/**
 * What a service contributes to a machine or a home: one module file and
 * the values its options are set to. A `Redacted` value is a secret: Alchemy
 * writes it to a private file on the target and sets the option to that
 * file's path, so it never lands in the Nix store.
 *
 * `C` only exists for the type checker: a `homeManager` module cannot be
 * bound to a `Nix.Machine`, nor a `nixos`/`darwin` one to a `Nix.Home`.
 */
export interface NixModuleBinding<C extends ModuleClass = ModuleClass> {
  file: string;
  /** Content hash of `file`, so editing the module shows on its service. */
  sha256: string;
  values: unknown;
  readonly __class?: C;
}

type Str = string | Redacted.Redacted<string>;

/**
 * Values for an option tree: what a service may set. Any string option also
 * takes a secret, and any value may be an Output another resource produces.
 */
export type NixValues<T> = T extends string
  ? Str | Output<Str>
  : T extends number | boolean | null
    ? T | Output<T>
    : T extends ReadonlyArray<infer E>
      ? ReadonlyArray<NixValues<E>> | Output<T>
      : T extends object
        ? { [K in keyof T]: NixValues<T[K]> }
        : T | Output<T>;

/** Binds `module` with typed values for its options. */
export const nixModule = <O, C extends ModuleClass = never>(
  module: NixModule<O, C>,
  values: NoInfer<NixValues<O>>,
): Input<NixModuleBinding<C>> => {
  if (module?.kind !== "nixos-module") {
    throw new Error(
      "not a .nix module import: load alchemix's hook (NODE_OPTIONS=--import ./src/register.mjs)",
    );
  }
  return {
    file: module.fileName,
    sha256: createHash("sha256").update(fs.readFileSync(module.fileName)).digest("hex"),
    values,
  } as Input<NixModuleBinding<C>>;
};

/** Latest binding per service id, in a stable order. */
export const modulesOf = (bindings: ReadonlyArray<{ sid: string; data: NixModuleBinding }>) =>
  [...new Map(bindings.map((b) => [b.sid, b.data])).entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sid, data]): Module => ({ sid, ...data }));

/**
 * A module to evaluate: a `.nix` file set with `values` (from a binding), or
 * `inline`, a config written in TypeScript and rendered to Nix.
 */
export type Module = { sid: string; values: unknown } & (
  | { file: string; sha256: string; inline?: undefined }
  | { inline: true; file?: undefined; imports?: ReadonlyArray<unknown> }
);

/** The target's own TypeScript config (and `packages`) as inline modules. */
export const inlineModules = (
  config: unknown,
  packages: unknown[] | undefined,
  packagesAt: string[],
  imports: ReadonlyArray<unknown> = [],
) => {
  const out: Module[] = [];
  if (config !== undefined || imports.length)
    out.push({ sid: "_config", inline: true, values: config ?? {}, imports });
  if (packages?.length) {
    const tree = packagesAt.reduceRight<unknown>((acc, k) => ({ [k]: acc }), packages);
    out.push({ sid: "_packages", inline: true, values: tree });
  }
  return out;
};

/**
 * Splits a module's values into plain config (each secret replaced by the
 * path of its file under `dir` on the target) and the secrets to write there.
 */
const splitSecrets = (dir: string, sid: string, values: unknown) => {
  const secrets: Array<{ path: string; value: Redacted.Redacted<string> }> = [];
  const walk = (v: unknown, at: string[]): unknown => {
    if (Redacted.isRedacted(v)) {
      const file = `${dir}/${sid}/${at.join(".")}`;
      secrets.push({ path: file, value: v as Redacted.Redacted<string> });
      return file;
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...at, String(i)]));
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, [...at, k])]));
    }
    return v;
  };
  return { config: walk(values, []), secrets };
};

/**
 * Writes `entry.nix` for a target and evaluates it to a derivation: `nixFile`
 * (one of nix/*.nix) called with `args` plus `modules`, each module imported
 * with its values as config. Cheap enough to run at plan time; nothing is
 * built and nothing on the target changes.
 */
export const evaluate = (
  dir: string,
  nixFile: string,
  args: Record<string, string | undefined>,
  modules: Module[],
  secretsDir: string,
) =>
  Effect.gen(function* () {
    yield* Effect.sync(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      for (const m of modules) {
        const config = splitSecrets(secretsDir, m.sid, m.values).config;
        if (m.inline) fs.writeFileSync(path.join(dir, `${m.sid}.nix`), renderModule(config, m.imports));
        else fs.writeFileSync(path.join(dir, `${m.sid}.json`), JSON.stringify(config, null, 2));
      }
      const imports = modules
        .map((m) =>
          m.inline
            ? `    ./${m.sid}.nix`
            : `    { imports = [ ${JSON.stringify(m.file)} ]; config = builtins.fromJSON (builtins.readFile ./${m.sid}.json); }`,
        )
        .join("\n");
      const attrs = Object.entries(args)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `  ${k} = ${v};`)
        .join("\n");
      fs.writeFileSync(
        path.join(dir, "entry.nix"),
        `# Generated by alchemix.
import ${JSON.stringify(path.join(ROOT, "nix", nixFile))} {
${attrs}
  modules = [
${imports}
  ];
}
`,
      );
    });
    // Flakes: TypeScript configs may use `flakes.<input>.<package>` (builtins.getFlake).
    const out = yield* run("nix-instantiate", [
      "--extra-experimental-features",
      "nix-command flakes",
      path.join(dir, "entry.nix"),
      "--quiet",
    ]);
    return out.trim().split("\n").at(-1)!;
  });

/** Nix literals for {@link evaluate} args. */
export const nixString = (s: string) => JSON.stringify(s);
export const nixPath = (p: string) => JSON.stringify(path.resolve(ROOT, p));
export const nixImport = (p: string) => `import ${JSON.stringify(path.resolve(ROOT, p))}`;

/** Builds a derivation locally and returns its output path. */
export const realise = (drvPath: string) =>
  run("nix-store", ["--realise", drvPath, "--quiet"]).pipe(
    Effect.map((out) => out.trim().split("\n").at(-1)!),
  );

/**
 * Writes each module's secrets to private files under `dir` on the target,
 * and removes those of services no longer bound.
 */
export const writeSecrets = (
  t: Target,
  dir: string,
  modules: Module[],
  options: { root?: boolean } = {},
) =>
  Effect.forEach(modules, (m) =>
    Effect.forEach(splitSecrets(dir, m.sid, m.values).secrets, ({ path: file, value }) =>
      exec(
        t,
        `umask 077 && mkdir -p ${shellQuote(`${dir}/${m.sid}`)} && cat > ${shellQuote(file)}`,
        { input: Redacted.value(value), root: options.root },
      ),
    ),
  ).pipe(
    Effect.andThen(
      exec(
        t,
        `umask 077 && mkdir -p ${shellQuote(dir)} && cd ${shellQuote(dir)} && for d in *; do [ -e "$d" ] || continue; case " ${modules.map((m) => m.sid).join(" ")} " in *" $d "*) ;; *) rm -rf -- "$d";; esac; done`,
        { root: options.root },
      ),
    ),
  );

export const short = (storePath: string) =>
  storePath === "" ? "(none)" : path.basename(storePath).slice(0, 12);
