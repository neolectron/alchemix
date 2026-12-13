import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Provider from "alchemy/Provider";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import type { Output } from "alchemy/Output";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { NixError, run } from "./exec.ts";

export interface SshTarget {
  host: string;
  /** @default 22 */
  port?: number;
  /** @default "root" */
  user?: string;
  /** Private key used for SSH and `nix copy`. */
  identityFile?: string;
  /**
   * The machine's SSH host public key (`ssh-ed25519 AAAA…`). SSH refuses any
   * other key, so a deploy never talks to an impostor.
   */
  hostKey: string;
}

export interface MachineProps {
  /**
   * The machine's own NixOS configuration (hardware, users, SSH…), as a
   * path to a module. Every deploy builds `configuration + contributed modules`.
   */
  configuration: string;
  /** How Alchemy reaches the machine. */
  ssh: SshTarget;
  /**
   * Address other machines use to reach services on this one.
   * @default ssh.host
   */
  address?: string;
  /**
   * nixpkgs to build with.
   * @default the pin in nix/nixpkgs.nix
   */
  nixpkgs?: string;
  /**
   * Nix secret signing key (`nix key generate-secret`). Every closure is
   * signed with it before it is copied, and the machine only accepts paths
   * signed by a key its configuration trusts (`nix.settings.trusted-public-keys`).
   */
  signingKey: string;
}

/**
 * What a service resource contributes to a machine: one NixOS module file
 * and the values its options are set to. A `Redacted` value is a secret:
 * Alchemy writes it to a root-only file on the machine and sets the option
 * to that file's path, so it never lands in the Nix store.
 */
export interface NixModuleBinding {
  file: string;
  /** Content hash of `file`, so editing the module shows on its service. */
  sha256: string;
  values: unknown;
}

export interface MachineAttributes {
  /** Store path of the active system, as read from the machine. */
  toplevel: string;
  /**
   * Derivation of the system Alchemy last deployed. Plans compare it with a
   * fresh evaluation, so any change that alters the build (base
   * configuration, nixpkgs, a module file) plans an update.
   */
  drvPath: string;
  address: string;
  /** Ids of the services whose modules are part of `toplevel`. */
  modules: string[];
}

/**
 * A NixOS host. It is adopted, not created: deploying makes it run its base
 * configuration plus every module service resources bound to it, in one
 * atomic `switch-to-configuration`. Destroying returns it to the base
 * configuration.
 */
export interface Machine extends Resource<
  "Nix.Machine",
  MachineProps,
  MachineAttributes,
  NixModuleBinding
> {}

export const Machine = Resource<Machine>("Nix.Machine");

const ROOT = path.resolve(import.meta.dirname, "..");
const SECRETS_DIR = "/var/lib/alchemix/secrets";

/**
 * A known_hosts file holding only the pinned host key, under a fixed alias,
 * so the key is checked whatever host and port reach the machine.
 */
const knownHosts = (t: SshTarget) => {
  const line = t.hostKey
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^(ssh-|ecdsa-|sk-)/.test(l));
  if (line === undefined) throw new Error(`not an SSH public key: ${JSON.stringify(t.hostKey)}`);
  const key = line.split(/\s+/).slice(0, 2).join(" ");
  const file = path.join(
    ROOT,
    ".alchemix",
    "known_hosts",
    createHash("sha256").update(key).digest("hex").slice(0, 16),
  );
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `alchemix-machine ${key}\n`);
  }
  return file;
};

const sshArgs = (t: SshTarget) => [
  "-p",
  String(t.port ?? 22),
  ...(t.identityFile ? ["-i", path.resolve(t.identityFile)] : []),
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  `UserKnownHostsFile=${knownHosts(t)}`,
  "-o",
  "HostKeyAlias=alchemix-machine",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "LogLevel=ERROR",
  "-o",
  "BatchMode=yes",
];

const destination = (t: SshTarget) => `${t.user ?? "root"}@${t.host}`;

const ssh = (t: SshTarget, command: string, input?: string) =>
  run("ssh", [...sshArgs(t), destination(t), command], { input }).pipe(
    Effect.mapError(
      (e) =>
        new NixError({
          command: e.command,
          message: /exited with 255/.test(e.message)
            ? `cannot reach ${destination(t)} on port ${t.port ?? 22} over SSH: ${e.message.replace(/^ssh exited with 255: /, "")}`
            : e.message,
        }),
    ),
  );

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The store path of the system the machine is running right now. */
export const currentSystem = (t: SshTarget) =>
  ssh(t, "readlink /run/current-system").pipe(Effect.map((s) => s.trim()));

/** Latest binding per service id, in a stable order. */
const modulesOf = (bindings: ReadonlyArray<{ sid: string; data: NixModuleBinding }>) =>
  [...new Map(bindings.map((b) => [b.sid, b.data])).entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sid, data]) => ({ sid, ...data }));

type Module = ReturnType<typeof modulesOf>[number];

const secretPath = (sid: string, name: string) => `${SECRETS_DIR}/${sid}/${name}`;

/**
 * Splits a module's values into plain config (each secret replaced by the
 * path of its file on the machine) and the secrets to write there.
 */
const splitSecrets = (sid: string, values: unknown) => {
  const secrets: Array<{ path: string; value: Redacted.Redacted<string> }> = [];
  const walk = (v: unknown, at: string[]): unknown => {
    if (Redacted.isRedacted(v)) {
      const file = secretPath(sid, at.join("."));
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
 * Writes `system.nix` (base configuration + bound modules) for a machine and
 * evaluates it to a derivation. Cheap enough to run at plan time; nothing is
 * built and nothing on the machine changes.
 */
const evaluate = (dir: string, id: string, props: MachineProps, modules: Module[]) =>
  Effect.gen(function* () {
    yield* Effect.sync(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      for (const m of modules) {
        fs.writeFileSync(
          path.join(dir, `${m.sid}.json`),
          JSON.stringify(splitSecrets(m.sid, m.values).config, null, 2),
        );
      }
      const imports = modules
        .map(
          (m) =>
            `    { imports = [ ${JSON.stringify(m.file)} ]; config = builtins.fromJSON (builtins.readFile ./${m.sid}.json); }`,
        )
        .join("\n");
      fs.writeFileSync(
        path.join(dir, "system.nix"),
        `# Generated by alchemix for Nix.Machine "${id}".
(import ${JSON.stringify(path.join(ROOT, "nix", "machine.nix"))} {
  configuration = ${JSON.stringify(path.resolve(props.configuration))};
  modules = [
${imports}
  ];${props.nixpkgs ? `\n  nixpkgs = ${JSON.stringify(path.resolve(props.nixpkgs))};` : ""}
}).config.system.build.toplevel
`,
      );
    });
    const out = yield* run("nix-instantiate", [path.join(dir, "system.nix"), "--quiet"]);
    return out.trim().split("\n").at(-1)!;
  });

/** Builds a derivation locally and returns its output path. */
const realise = (drvPath: string) =>
  run("nix-store", ["--realise", drvPath, "--quiet"]).pipe(
    Effect.map((out) => out.trim().split("\n").at(-1)!),
  );

/** Writes each secret to the machine as a root-only file, outside the store. */
const writeSecrets = (t: SshTarget, modules: Module[]) =>
  Effect.forEach(modules, (m) =>
    Effect.forEach(splitSecrets(m.sid, m.values).secrets, ({ path: file, value }) =>
      ssh(
        t,
        `install -d -m 0700 ${SECRETS_DIR} ${SECRETS_DIR}/${m.sid} && umask 077 && cat > ${shellQuote(file)}`,
        Redacted.value(value),
      ),
    ),
  ).pipe(
    // Secrets of services no longer bound to this machine are removed.
    Effect.andThen(
      ssh(
        t,
        `mkdir -p ${SECRETS_DIR} && cd ${SECRETS_DIR} && for d in *; do case " ${modules.map((m) => m.sid).join(" ")} " in *" $d "*) ;; *) rm -rf -- "$d";; esac; done`,
      ),
    ),
  );

/**
 * Signs the closure, copies it, and atomically activates it, as
 * nixos-rebuild does. Signing goes through a local binary cache because
 * signing paths in the daemon's store needs a trusted user; the copy to the
 * machine then checks signatures like any substitution would.
 */
const activate = (t: SshTarget, signingKey: string, toplevel: string) =>
  Effect.gen(function* () {
    const cache = `file://${path.join(ROOT, ".alchemix", "cache")}`;
    yield* run("nix", [
      "copy",
      "--to",
      `${cache}?compression=zstd&secret-key=${path.resolve(signingKey)}`,
      toplevel,
    ]);
    yield* run("nix", ["copy", "--from", cache, "--to", `ssh-ng://${destination(t)}`, toplevel], {
      env: { NIX_SSHOPTS: sshArgs(t).join(" ") },
    });
    yield* ssh(
      t,
      `nix-env -p /nix/var/nix/profiles/system --set ${toplevel} && ${toplevel}/bin/switch-to-configuration switch`,
    );
  });

const short = (toplevel: string) => path.basename(toplevel).slice(0, 12);

/** Deploys `modules` on top of the base configuration, unless already active. */
const converge = (
  id: string,
  props: MachineProps,
  modules: Module[],
  note: (message: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const drvPath = yield* evaluate(path.join(ROOT, ".alchemix", "build", id), id, props, modules);
    const toplevel = yield* realise(drvPath);
    yield* writeSecrets(props.ssh, modules);
    const current = yield* currentSystem(props.ssh);
    if (current === toplevel) {
      yield* note(`unchanged: ${short(toplevel)} is already active, nothing to switch`);
    } else {
      yield* note(`switching ${short(current)} -> ${short(toplevel)}`);
      yield* activate(props.ssh, props.signingKey, toplevel);
    }
    return { drvPath, toplevel };
  });

export const MachineProvider = () =>
  Provider.succeed(Machine, {
    reconcile: Effect.fn(function* ({ id, news, bindings, session }) {
      const modules = modulesOf(bindings);
      const { drvPath, toplevel } = yield* converge(id, news, modules, (m) =>
        session.note(m),
      );
      return {
        toplevel,
        drvPath,
        address: news.address ?? news.ssh.host,
        modules: modules.map((m) => m.sid),
      };
    }),
    // Re-evaluates the system and compares derivations, so a change Alchemy
    // can't see in props (the base configuration file, nixpkgs) still plans
    // an update. Unresolved inputs mean an upstream changes anyway.
    diff: Effect.fn(function* ({ id, news, newBindings, output }) {
      if (output === undefined || !isResolved(news) || !isResolved(newBindings)) return;
      const drvPath = yield* evaluate(
        path.join(ROOT, ".alchemix", "plan", id),
        id,
        news,
        modulesOf(newBindings),
      );
      if (drvPath === output.drvPath) return;
      // Machines that only consume this one's address need not redeploy.
      const stables = (news.address ?? news.ssh.host) === output.address ? ["address"] : [];
      return { action: "update", stables } as const;
    }),
    // The machine is the source of truth: report what it actually runs, so a
    // rollback done on the machine shows up as drift.
    read: Effect.fn(function* ({ olds, output }) {
      if (output === undefined) return undefined;
      const toplevel = yield* currentSystem(olds.ssh);
      return { ...output, toplevel };
    }),
    delete: Effect.fn(function* ({ id, olds, session }) {
      yield* converge(id, olds, [], (m) => session.note(m));
    }),
  });

/** A `.nix` module as imported from TypeScript; `O` is its option tree. */
export interface NixModule<O> {
  readonly kind: "nixos-module";
  readonly fileName: string;
  readonly __options?: O;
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

/** Binds `module` to a machine with typed values for its options. */
export const nixModule = <O>(
  module: NixModule<O>,
  values: NoInfer<NixValues<O>>,
): Input<NixModuleBinding> => {
  if (module?.kind !== "nixos-module") {
    throw new Error(
      "not a .nix module import: load alchemix's hook (NODE_OPTIONS=--import ./src/register.mjs)",
    );
  }
  return {
    file: module.fileName,
    sha256: createHash("sha256").update(fs.readFileSync(module.fileName)).digest("hex"),
    values,
  } as Input<NixModuleBinding>;
};

export { NixError };
