/**
 * End to end on macOS (the GitHub Actions macOS runner): the real `alchemy`
 * CLI deploys nix-darwin and the current user's home-manager home on this
 * machine, through darwin.run.ts. Needs passwordless sudo.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const STAGE = "darwin-e2e";
const HOME = os.homedir();

const sh = (cmd: string, args: string[], env: Record<string, string> = {}, ok = [0]) => {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!ok.includes(r.status ?? -1)) {
    throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
};
const bash = (command: string) =>
  sh("bash", ["-c", `export PATH=$HOME/.nix-profile/bin:$PATH; ${command}`]).trim();
const alchemy = (args: string[], env: Record<string, string> = {}, ok = [0]) => {
  const out = sh(
    "node_modules/.bin/alchemy",
    [...args, "--config", "darwin.run.ts", "--no-input", "--stage", STAGE],
    { NODE_OPTIONS: "--import ./src/register.mjs", ...env },
    ok,
  );
  fs.mkdirSync(path.join(ROOT, ".alchemix"), { recursive: true });
  fs.appendFileSync(path.join(ROOT, ".alchemix", "darwin.log"), `$ alchemy ${args.join(" ")}\n${out}\n`);
  return out;
};
const valueOf = (out: string, key: string) => out.match(new RegExp(`${key}: '([^']+)'`))![1]!;
const KEY = `${HOME}/.local/state/alchemix/secrets/claude/alchemix.claudeCode.apiKeyFile`;
const status = (withKey: boolean, port = 8317) =>
  bash(
    `curl -s -m 5 -o /dev/null -w '%{http_code}' ${withKey ? `-H "Authorization: Bearer $(cat ${KEY})"` : ""} http://127.0.0.1:${port}/v1/models || true`,
  );
const waitForProxy = (port = 8317) =>
  bash(`for i in $(seq 120); do curl -s -m 1 -o /dev/null http://127.0.0.1:${port}/ && exit 0; sleep 0.5; done; exit 1`);
const NEW_PORT = { PROXY_PORT: "8318" };

describe.skipIf(process.platform !== "darwin")("nix-darwin + home-manager on this Mac", () => {
  let mac = "";
  let me = "";

  test("create: nix-darwin runs the proxy as a launchd daemon, the user's home reaches it", () => {
    fs.rmSync(path.join(ROOT, ".alchemy"), { recursive: true, force: true });
    const out = alchemy(["deploy", "--yes"]);
    mac = valueOf(out, "mac");
    me = valueOf(out, "me");
    expect(mac).toMatch(/darwin-system/);
    expect(bash("readlink /run/current-system")).toBe(mac);
    expect(bash("sudo launchctl print system/org.nixos.cliproxyapi | grep -c 'state = running'")).toBe("1");
    expect(bash("readlink -f $HOME/.local/state/nix/profiles/home-manager")).toBe(me);
    expect(bash("cat ~/.config/alchemix/inference.json")).toBe('{"baseUrl":"http://127.0.0.1:8317"}');
    waitForProxy();
    expect(status(false)).toBe("401");
    expect(status(true)).toBe("200");
    expect(bash("claude --version")).toContain("Claude Code");
    expect(bash(`stat -f '%Su %Lp' ${KEY}`)).toBe(`${os.userInfo().username} 600`);
  });

  test("no-op: an unchanged stack plans nothing", () => {
    expect(alchemy(["deploy", "--yes"])).toContain("Done: 0 succeeded");
  });

  test("update: a new port switches the Mac and re-activates the home", () => {
    const out = alchemy(["deploy", "--yes"], NEW_PORT);
    expect(out).toMatch(/\[mac\] switching/);
    expect(out).toMatch(/\[me\] activating/);
    mac = valueOf(out, "mac");
    expect(bash("cat ~/.config/alchemix/inference.json")).toBe('{"baseUrl":"http://127.0.0.1:8318"}');
    waitForProxy(8318);
    expect(status(true, 8318)).toBe("200");
  });

  test("drift: a darwin rollback is detected and repaired", () => {
    bash("sudo nix-env -p /nix/var/nix/profiles/system --rollback && sudo $(readlink -f /nix/var/nix/profiles/system)/activate >/dev/null");
    expect(bash("readlink /run/current-system")).not.toBe(mac);
    expect(alchemy(["drift"], NEW_PORT, [2])).toMatch(/\[mac\] update/);
    expect(alchemy(["drift", "--repair"], NEW_PORT)).toMatch(/\[mac\] switching/);
    expect(bash("readlink /run/current-system")).toBe(mac);
    waitForProxy(8318);
    expect(status(true, 8318)).toBe("200");
  });

  test("remove a service: the home activates without Claude Code", () => {
    const out = alchemy(["deploy", "--yes"], { ...NEW_PORT, WITH_CLAUDE: "false" });
    expect(out).toMatch(/\[me\/claude\] unbind/);
    expect(out).toMatch(/\[mac\] noop/);
    expect(bash("command -v claude || echo none")).toBe("none");
    expect(bash("ls -A ~/.local/state/alchemix/secrets")).toBe("");
  });

  test("destroy: the Mac returns to its base nix-darwin configuration", () => {
    alchemy(["destroy", "--yes"], { ...NEW_PORT, WITH_CLAUDE: "false" });
    expect(bash("sudo launchctl print system/org.nixos.cliproxyapi >/dev/null 2>&1 && echo present || echo gone")).toBe("gone");
    expect(bash("sudo ls -A /var/lib/alchemix/secrets")).toBe("");
  });
});
