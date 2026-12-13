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

const ssh = (port: number, command: string) =>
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
    "root@127.0.0.1",
    command,
  ]).trim();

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
  ssh(
    LAPTOP,
    `curl -s -m 5 -o /dev/null -w '%{http_code}' ${withKey ? `-H "Authorization: Bearer $(cat /var/lib/alchemix/secrets/claude/alchemix.claudeCode.apiKeyFile)"` : ""} http://192.168.77.10:${port}/v1/models || true`,
  );
/** Waits for a freshly (re)started proxy to listen on `port`. */
const waitForProxy = (port: number) =>
  ssh(
    LAPTOP,
    `for i in $(seq 60); do curl -s -m 1 -o /dev/null http://192.168.77.10:${port}/ && exit 0; sleep 0.5; done; exit 1`,
  );

let server = "";
let laptop = "";

beforeAll(() => {
  sh("vm/down.sh", []);
  fs.rmSync(path.join(ROOT, ".alchemy"), { recursive: true, force: true });
  fs.rmSync(path.join(ROOT, ".alchemix", "e2e.log"), { force: true });
  sh("vm/up.sh", []);
});

afterAll(() => {
  if (!process.env.KEEP_VMS) sh("vm/down.sh", []);
});

describe("Nix.Machine", () => {
  test("create: both machines switch, the laptop reaches the server's proxy", () => {
    const out = deploy();
    server = toplevelOf(out, "server");
    laptop = toplevelOf(out, "laptop");
    // The laptop needs the server's address, unknown before the server
    // exists, so it only starts once the server has switched.
    expect(out.indexOf("[server] switching")).toBeLessThan(out.indexOf("[laptop] creating"));

    expect(current(SERVER)).toBe(server);
    expect(current(LAPTOP)).toBe(laptop);
    expect(ssh(SERVER, "systemctl is-active cliproxyapi")).toBe("active");
    // Cross-machine wiring: the laptop's module got the server's address.
    expect(ssh(LAPTOP, "cat /etc/alchemix/inference.json")).toBe(
      '{"baseUrl":"http://192.168.77.10:8317"}',
    );
    waitForProxy(8317);
    expect(proxyStatus(8317, false)).toBe("401");
    expect(proxyStatus(8317, true)).toBe("200");
    expect(ssh(LAPTOP, "claude --version")).toContain("Claude Code");
  });

  test("the API key reaches both machines but never the Nix store", () => {
    const key = ssh(SERVER, "cat /var/lib/alchemix/secrets/cliproxy/alchemix.cliproxy.apiKeyFile");
    expect(key).toHaveLength(48);
    expect(ssh(LAPTOP, "cat /var/lib/alchemix/secrets/claude/alchemix.claudeCode.apiKeyFile")).toBe(key);
    for (const [port, top] of [
      [SERVER, server],
      [LAPTOP, laptop],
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
    expect(ssh(LAPTOP, `nix path-info --sigs ${laptop}`)).toMatch(/\talchemix-1:/);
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
    expect(out).not.toContain("switching");
    expect(generations(SERVER)).toBe(before);
    expect(ssh(SERVER, "systemctl show -p ActiveEnterTimestampMonotonic cliproxyapi")).toBe(since);
  });

  test("update: a new port re-deploys the server and, through the graph, the laptop", () => {
    const out = deploy([], { PROXY_PORT: "8318" });
    expect(out).toMatch(/\[server\] switching/);
    expect(out).toMatch(/\[laptop\] switching/);
    // The server's address is stable and the port is known at plan time, so
    // the laptop's input is resolved up front and both deploy in parallel.
    server = toplevelOf(out, "server");
    laptop = toplevelOf(out, "laptop");
    expect(current(SERVER)).toBe(server);
    expect(current(LAPTOP)).toBe(laptop);
    expect(ssh(LAPTOP, "cat /etc/alchemix/inference.json")).toBe(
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
      expect(out).toMatch(/\[laptop\] noop/); // its input, the server's address, did not change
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
    expect(current(SERVER)).toBe(booted(SERVER)); // detection alone changes nothing

    const repaired = alchemy(["drift", "--repair"], { PROXY_PORT: "8318" });
    expect(repaired).toMatch(/\[server\] switching/);
    expect(current(SERVER)).toBe(server);
    expect(ssh(SERVER, "systemctl is-active cliproxyapi")).toBe("active");
    waitForProxy(8318);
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

  test("remove a service: the laptop switches without Claude Code, its secret is deleted", () => {
    const out = deploy([], { PROXY_PORT: "8318", WITH_CLAUDE: "false" });
    expect(out).toMatch(/\[laptop\/claude\] unbind/);
    expect(out).toMatch(/\[server\] noop/);
    expect(out).toMatch(/\[laptop\] switching/);
    expect(ssh(LAPTOP, "command -v claude || echo none")).toBe("none");
    expect(ssh(LAPTOP, "test -e /etc/alchemix/inference.json && echo present || echo gone")).toBe("gone");
    expect(ssh(LAPTOP, "ls -A /var/lib/alchemix/secrets")).toBe("");
    expect(current(SERVER)).toBe(server);
    expect(ssh(SERVER, "systemctl is-active cliproxyapi")).toBe("active");
  });

  test("destroy: both machines return to their base configuration, secrets removed", () => {
    alchemy(["destroy", "--yes"], { PROXY_PORT: "8318", WITH_CLAUDE: "false" });
    expect(current(SERVER)).toBe(booted(SERVER));
    expect(current(LAPTOP)).toBe(booted(LAPTOP));
    expect(ssh(SERVER, "systemctl cat cliproxyapi >/dev/null 2>&1 && echo present || echo gone")).toBe(
      "gone",
    );
    expect(ssh(SERVER, "ls -A /var/lib/alchemix/secrets")).toBe("");
    expect(ssh(LAPTOP, "ls -A /var/lib/alchemix/secrets")).toBe("");
    expect(ssh(LAPTOP, "command -v claude || echo none")).toBe("none");
  });
});
