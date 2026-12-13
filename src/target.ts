import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import { NixError, run } from "./exec.ts";

export const ROOT = path.resolve(import.meta.dirname, "..");

export type System = "x86_64-linux" | "aarch64-linux" | "x86_64-darwin" | "aarch64-darwin";

export const isDarwin = (system: System) => system.endsWith("-darwin");

/** The system Alchemy itself runs on. */
export const localSystem = (): System =>
  `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "darwin" : "linux"}`;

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

/** Where commands run: a machine over SSH, or this machine when `undefined`. */
export type Target = SshTarget | undefined;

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

export const destination = (t: SshTarget) => `${t.user ?? "root"}@${t.host}`;

export const describe = (t: Target) => (t ? destination(t) : "this machine");

export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Runs a shell command on the target. Locally, `root` runs it through
 * `sudo -n` unless Alchemy already runs as root; over SSH the command runs
 * as the SSH user.
 */
export const exec = (
  t: Target,
  command: string,
  options: { input?: string; root?: boolean } = {},
) => {
  if (t === undefined) {
    return options.root && process.getuid?.() !== 0
      ? run("sudo", ["-n", "env", `PATH=${process.env.PATH ?? ""}`, "sh", "-c", command], options)
      : run("sh", ["-c", command], options);
  }
  return run("ssh", [...sshArgs(t), destination(t), command], options).pipe(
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
};

/**
 * Makes `storePath` and its closure available on the target. Locally it was
 * built in place. Over SSH it is signed into a local binary cache (signing in
 * the daemon's store needs a trusted user) and copied from there, so the
 * machine checks signatures like any substitution, even for a non-root user.
 */
export const copyClosure = (t: Target, signingKey: string | undefined, storePath: string) =>
  Effect.gen(function* () {
    if (t === undefined) return;
    if (signingKey === undefined) {
      return yield* Effect.fail(
        new NixError({
          command: "nix copy",
          message: `a signingKey is required to deploy to ${destination(t)}`,
        }),
      );
    }
    const cache = `file://${path.join(ROOT, ".alchemix", "cache")}`;
    yield* run("nix", [
      "copy",
      "--to",
      `${cache}?compression=zstd&secret-key=${path.resolve(signingKey)}`,
      storePath,
    ]);
    yield* run("nix", ["copy", "--from", cache, "--to", `ssh-ng://${destination(t)}`, storePath], {
      env: { NIX_SSHOPTS: sshArgs(t).join(" ") },
    });
  });
