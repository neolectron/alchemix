/**
 * End to end: real `alchemy` CLI, real NixOS VMs (vm/up.sh), real SSH.
 *
 * The tests run in order and share the VMs; each step builds on the last.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const STAGE = "e2e";
const SERVER = 2201;
const LAPTOP = 2202;

/** Runs a command; fails unless it exits with one of `ok` (default 0). */
const sh = (
  cmd: string,
  args: string[],
  env: Record<string, string> = {},
  ok: number[] = [0],
) => {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!ok.includes(r.status ?? -1)) {
    throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
};

const SSH_OPTS = (port: number) =>
  `-p ${port} -i .alchemix/ssh/id_ed25519 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR`;

const ssh = (port: number, command: string, user = "root") =>
  sh("ssh", [
    "-n",
    "-i",
    ".alchemix/ssh/id_ed25519",
    "-p",
    String(port),
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "LogLevel=ERROR",
    `${user}@127.0.0.1`,
    command,
  ]).trim();
/** Runs a command as alice on the laptop, with her home-manager profile on PATH. */
const asAlice = (command: string) =>
  ssh(LAPTOP, `export PATH=$HOME/.nix-profile/bin:$PATH; ${command}`, "alice");
const ALICE_KEY = "~/.local/state/alchemix/secrets/claude/alchemix.claudeCode.apiKeyFile";
const ALICE_PROFILE = "~/.local/state/nix/profiles/home-manager";
const aliceGeneration = () => asAlice(`readlink -f ${ALICE_PROFILE}`);

const alchemy = (args: string[], env: Record<string, string> = {}, ok = [0]) => {
  const out = sh("node_modules/.bin/alchemy", [...args, "--no-input", "--stage", STAGE], {
    NODE_OPTIONS: "--import ./src/register.mjs",
    ...env,
  }, ok);
  fs.appendFileSync(path.join(ROOT, ".alchemix", "e2e.log"), `$ alchemy ${args.join(" ")}\n${out}\n`);
  return out;
};
const deploy = (extra: string[] = [], env: Record<string, string> = {}) =>
  alchemy(["deploy", "--yes", ...extra], env);

const toplevelOf = (out: string, machine: string) =>
  out.match(new RegExp(`${machine}: '(/nix/store/[^']+)'`))![1]!;
const current = (port: number) => ssh(port, "readlink /run/current-system");
const booted = (port: number) => ssh(port, "readlink /run/booted-system");
const generations = (port: number) =>
  ssh(port, "ls /nix/var/nix/profiles | grep -c '^system-' || true");
/** HTTP status of the proxy as seen from the laptop ("000": nothing listens). */
const proxyStatus = (port: number, withKey: boolean) =>
  asAlice(
    `curl -s -m 5 -o /dev/null -w '%{http_code}' ${withKey ? `-H "Authorization: Bearer $(cat ${ALICE_KEY})"` : ""} http://192.168.77.10:${port}/v1/models || true`,
  );
/** Waits for a freshly (re)started proxy to listen on `port`. */
const waitForProxy = (port: number) =>
  ssh(
    LAPTOP,
    `for i in $(seq 60); do curl -s -m 1 -o /dev/null http://192.168.77.10:${port}/ && exit 0; sleep 0.5; done; exit 1`,
  );

let server = "";
let laptop = "";
let alice = "";

const linux = process.platform === "linux";

beforeAll(() => {
  if (!linux) return;
  sh("vm/down.sh", []);
  fs.rmSync(path.join(ROOT, ".alchemy"), { recursive: true, force: true });
  fs.rmSync(path.join(ROOT, ".alchemix", "e2e.log"), { force: true });
  sh("vm/up.sh", []);
});

afterAll(() => {
  if (linux && !process.env.KEEP_VMS) sh("vm/down.sh", []);
});

describe.skipIf(!linux)("Nix.Machine + Nix.Home on two NixOS VMs", () => {
  test("create: the server runs the proxy, alice's home on the laptop reaches it", () => {
    const out = deploy();
    server = toplevelOf(out, "server");
    laptop = toplevelOf(out, "laptop");
    alice = toplevelOf(out, "alice");
    // Alice's home needs the server's address, unknown before the server
    // exists, so it only starts once the server has switched.
    expect(out.indexOf("[server] switching")).toBeLessThan(out.indexOf("[alice] creating"));
    expect(out).toMatch(/\[alice\] activating \(none\) -> \S+ for alice on alice@127\.0\.0\.1/);

    expect(current(SERVER)).toBe(server);
    expect(current(LAPTOP)).toBe(laptop);
    expect(ssh(SERVER, "systemctl is-active cliproxyapi")).toBe("active");
    // Deployed as alice, not root: her profile, her files.
    expect(aliceGeneration()).toBe(alice);
    expect(ssh(LAPTOP, "stat -c %U /home/alice/.local/state/nix/profiles")).toBe("alice");
    // Cross-machine wiring: alice's home-manager module got the server's address.
    expect(asAlice("cat ~/.config/alchemix/inference.json")).toBe(
      '{"baseUrl":"http://192.168.77.10:8317"}',
    );
    waitForProxy(8317);
    expect(proxyStatus(8317, false)).toBe("401");
    expect(proxyStatus(8317, true)).toBe("200");
    expect(asAlice("claude --version")).toContain("Claude Code");
    // Not installed system-wide: only alice has it.
    expect(ssh(LAPTOP, "command -v claude || echo none")).toBe("none");
  });

  test("TypeScript-only config: alice's shell setup, packages and custom derivations, no .nix file", () => {
    // features/terminal.ts: home-manager options typed from generated/home.ts.
    const tmux = asAlice("cat ~/.config/tmux/tmux.conf");
    expect(tmux).toMatch(/mode-keys\s+vi/);
    expect(tmux).toMatch(/history-limit\s+50000/);
    expect(tmux).toContain("set -g renumber-windows on");
    expect(asAlice("grep -c 'alias -- ll=' ~/.zshrc")).toBe("1");
    expect(asAlice("grep -c 0fetch ~/.zshrc")).toBe("1"); // mkOrder + getExe of a flake package
    expect(asAlice("cat ~/.config/starship.toml")).toContain("truncation_length = 3");
    // Packages: nixpkgs by name ("jq", "ripgrep"), pkgs.eza, a locked flake input.
    for (const bin of ["jq", "rg", "eza", "7z", "tmux", "starship", "zoxide", "fzf", "0fetch"]) {
      expect(asAlice(`command -v ${bin}`)).toContain("/");
    }
    // Typed modules (Nix.module.*): typed `config` reads, rendered and deployed.
    expect(ssh(SERVER, "cat /etc/alchemix-typed")).toBe("server from a typed module");
    expect(asAlice("cat ~/.config/alchemix-typed")).toBe("home /home/alice, typed");
    // Derivations written in TypeScript (features/packages.ts).
    expect(asAlice("greet")).toBe("hello from a TypeScript derivation");
    expect(asAlice("mkdir -p /tmp/t/a/b && cd /tmp/t && ls-tree 2")).toMatch(/a\n.*b/s);
  });

  test("the API key reaches both machines but never the Nix store", () => {
    const key = ssh(SERVER, "cat /var/lib/alchemix/secrets/cliproxy/alchemix.cliproxy.apiKeyFile");
    expect(key).toHaveLength(48);
    expect(asAlice(`cat ${ALICE_KEY}`)).toBe(key);
    expect(asAlice(`stat -c '%U %a' ${ALICE_KEY}`)).toBe("alice 600");
    for (const [port, top] of [
      [SERVER, server],
      [LAPTOP, laptop],
      [LAPTOP, alice],
    ] as const) {
      const hits = ssh(
        port,
        `nix-store -qR ${top} | xargs grep -rlF ${key} 2>/dev/null | head -1; true`,
      );
      expect(hits).toBe("");
    }
  });

  test("signatures: deployed paths carry the deployer's signature; unsigned paths are refused", () => {
    expect(ssh(SERVER, `nix path-info --sigs ${server}`)).toMatch(/\talchemix-1:/);
    expect(ssh(LAPTOP, `nix path-info --sigs ${alice}`)).toMatch(/\talchemix-1:/);
    const unsigned = sh("nix-build", [
      "--no-out-link",
      "-E",
      `(import (import ./nix/nixpkgs.nix) {}).runCommand "unsigned-${Date.now()}" {} "echo > $out"`,
    ]).trim();
    const refused = spawnSync("nix", ["copy", "--to", "ssh-ng://root@127.0.0.1", unsigned], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, NIX_SSHOPTS: SSH_OPTS(SERVER) },
    });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("lacks a signature by a trusted key");
  });

  test("no-op: an unchanged stack plans nothing and touches nothing", () => {
    const before = generations(SERVER);
    const out = deploy();
    expect(out).toContain("Done: 0 succeeded");
    expect(generations(SERVER)).toBe(before);
  });

  test("same build hash: a forced reconcile builds, sees the same toplevel, does not switch", () => {
    const since = ssh(SERVER, "systemctl show -p ActiveEnterTimestampMonotonic cliproxyapi");
    const before = generations(SERVER);
    const out = deploy(["--force"]);
    expect(out).toMatch(/\[server\] unchanged: \S+ is already active, nothing to switch/);
    expect(out).toMatch(/\[laptop\] unchanged: \S+ is already active, nothing to switch/);
    expect(out).toMatch(/\[alice\] unchanged: \S+ is already active for alice/);
    expect(out).not.toContain("activating");
    expect(out).not.toContain("switching");
    expect(generations(SERVER)).toBe(before);
    expect(ssh(SERVER, "systemctl show -p ActiveEnterTimestampMonotonic cliproxyapi")).toBe(since);
  });

  test("update: a new port re-deploys the server and, through the graph, alice's home", () => {
    const out = deploy([], { PROXY_PORT: "8318" });
    expect(out).toMatch(/\[server\] switching/);
    expect(out).toMatch(/\[alice\] activating/);
    expect(out).toMatch(/\[laptop\] noop/); // nothing system-wide changes on the laptop
    server = toplevelOf(out, "server");
    alice = toplevelOf(out, "alice");
    expect(current(SERVER)).toBe(server);
    expect(current(LAPTOP)).toBe(laptop);
    expect(aliceGeneration()).toBe(alice);
    expect(asAlice("cat ~/.config/alchemix/inference.json")).toBe(
      '{"baseUrl":"http://192.168.77.10:8318"}',
    );
    waitForProxy(8318);
    expect(proxyStatus(8318, true)).toBe("200");
    expect(proxyStatus(8317, true)).toBe("000");
  });

  test("base change: editing the machine's own configuration plans an update without --force", () => {
    const file = path.join(ROOT, "vm", "server.nix");
    const original = fs.readFileSync(file, "utf8");
    try {
      fs.writeFileSync(
        file,
        `{ imports = [ (${original.trim()}) ]; environment.etc."alchemix-base".text = "v2"; }\n`,
      );
      const out = deploy([], { PROXY_PORT: "8318" });
      expect(out).toMatch(/\[server\] update/);
      expect(out).toMatch(/\[alice\] noop/); // its input, the server's address, did not change
      expect(out).toMatch(/\[server\] switching/);
      expect(ssh(SERVER, "cat /etc/alchemix-base")).toBe("v2");
    } finally {
      fs.writeFileSync(file, original);
    }
    const reverted = deploy([], { PROXY_PORT: "8318" });
    expect(reverted).toMatch(/\[server\] switching/);
    expect(current(SERVER)).toBe(server);
    expect(ssh(SERVER, "test -e /etc/alchemix-base && echo present || echo gone")).toBe("gone");
  });

  test("drift: a manual rollback on the machine is detected through read, then repaired", () => {
    ssh(
      SERVER,
      "B=$(readlink /run/booted-system); nix-env -p /nix/var/nix/profiles/system --set $B && $B/bin/switch-to-configuration switch >/dev/null 2>&1",
    );
    expect(current(SERVER)).toBe(booted(SERVER));
    expect(ssh(SERVER, "systemctl is-active cliproxyapi || true")).not.toBe("active");

    // `alchemy drift` exits 2 when it finds drift.
    const detected = alchemy(["drift"], { PROXY_PORT: "8318" }, [2]);
    expect(detected).toMatch(/\[server\] update/);
    expect(detected).toMatch(/\[laptop\] noop/);
    expect(detected).toMatch(/\[alice\] noop/);
    expect(current(SERVER)).toBe(booted(SERVER)); // detection alone changes nothing

    const repaired = alchemy(["drift", "--repair"], { PROXY_PORT: "8318" });
    expect(repaired).toMatch(/\[server\] switching/);
    expect(current(SERVER)).toBe(server);
    expect(ssh(SERVER, "systemctl is-active cliproxyapi")).toBe("active");
    waitForProxy(8318);
    expect(proxyStatus(8318, true)).toBe("200");
  });

  test("home drift: alice rolling back her own generation is detected, then repaired", () => {
    // The generation before the port change still points at port 8317.
    asAlice(
      `prev=$(ls -d ${ALICE_PROFILE}-*-link | sort -V | tail -2 | head -1); $(readlink -f $prev)/activate >/dev/null`,
    );
    expect(aliceGeneration()).not.toBe(alice);
    expect(asAlice("cat ~/.config/alchemix/inference.json")).toContain(":8317");

    const detected = alchemy(["drift"], { PROXY_PORT: "8318" }, [2]);
    expect(detected).toMatch(/\[alice\] update/);
    expect(detected).toMatch(/\[server\] noop/);
    expect(detected).toMatch(/\[laptop\] noop/);

    const repaired = alchemy(["drift", "--repair"], { PROXY_PORT: "8318" });
    expect(repaired).toMatch(/\[alice\] activating/);
    expect(aliceGeneration()).toBe(alice);
    expect(asAlice("cat ~/.config/alchemix/inference.json")).toContain(":8318");
    expect(proxyStatus(8318, true)).toBe("200");
  });

  test("host key: a machine presenting another key is refused before anything runs", () => {
    const file = path.join(ROOT, ".alchemix", "vms", "server.hostkey");
    const real = fs.readFileSync(file, "utf8");
    const impostor = fs.readFileSync(path.join(ROOT, ".alchemix", "vms", "laptop.hostkey"), "utf8");
    try {
      fs.writeFileSync(file, impostor);
      const r = spawnSync("node_modules/.bin/alchemy", ["deploy", "--yes", "--force", "--no-input", "--stage", STAGE], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "--import ./src/register.mjs", PROXY_PORT: "8318" },
      });
      const output = r.stdout + r.stderr;
      expect(r.status).not.toBe(0);
      expect(output).toContain("cannot reach root@127.0.0.1 on port 2201 over SSH");
      expect(output).toContain("Host key verification failed");
    } finally {
      fs.writeFileSync(file, real);
    }
    expect(current(SERVER)).toBe(server);
    // With the right key back, deploying works again and switches nothing.
    expect(deploy([], { PROXY_PORT: "8318" })).not.toContain("switching");
    expect(current(SERVER)).toBe(server);
  });

  test("remove a service: alice's home activates without Claude Code, her secret is deleted", () => {
    const out = deploy([], { PROXY_PORT: "8318", WITH_CLAUDE: "false" });
    expect(out).toMatch(/\[alice\/claude\] unbind/);
    expect(out).toMatch(/\[server\] noop/);
    expect(out).toMatch(/\[laptop\] noop/);
    expect(out).toMatch(/\[alice\] activating/);
    expect(asAlice("command -v claude || echo none")).toBe("none");
    expect(asAlice("test -e ~/.config/alchemix/inference.json && echo present || echo gone")).toBe("gone");
    expect(asAlice("ls -A ~/.local/state/alchemix/secrets")).toBe("");
    expect(current(SERVER)).toBe(server);
    expect(ssh(SERVER, "systemctl is-active cliproxyapi")).toBe("active");
  });

  test("destroy: machines and alice's home return to their base, secrets removed", () => {
    alchemy(["destroy", "--yes"], { PROXY_PORT: "8318", WITH_CLAUDE: "false" });
    expect(current(SERVER)).toBe(booted(SERVER));
    expect(current(LAPTOP)).toBe(booted(LAPTOP));
    expect(ssh(SERVER, "systemctl cat cliproxyapi >/dev/null 2>&1 && echo present || echo gone")).toBe(
      "gone",
    );
    expect(ssh(SERVER, "ls -A /var/lib/alchemix/secrets")).toBe("");
    expect(asAlice("ls -A ~/.local/state/alchemix/secrets")).toBe("");
    expect(asAlice("command -v claude || echo none")).toBe("none");
  });
});
