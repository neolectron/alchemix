/**
 * A workstation written from scratch in TypeScript: no .nix file, nothing
 * imported. Options are typed from nixpkgs / home-manager (pinned) and from
 * the flakes in gen/flakes.json (niri here), never from an existing config.
 */
import type { MachineProps } from "../src/Machine.ts";
import { flakeModules, mkDefault, mkIf, module, nix } from "../src/nix.ts";

const user = "alice";

/** The system: boot, disks, the user, niri. */
const system = module.nixos({ formals: ["config", "pkgs"], ellipsis: true }, ({ config, pkgs }) => ({
  boot: { loader: { "systemd-boot": { enable: true } } },
  fileSystems: { "/": { device: "/dev/disk/by-label/nixos", fsType: "ext4" } },
  networking: { hostName: "workstation", networkmanager: { enable: mkDefault(true) } },
  users: { users: { [user]: { isNormalUser: true, extraGroups: ["wheel", "networkmanager"] } } },
  // niri from nixpkgs (niri-flake's own build pins another nixpkgs).
  programs: { niri: { enable: true, package: pkgs.niri } },
  environment: {
    systemPackages: [pkgs.ghostty, pkgs.eza],
    etc: { "workstation/hostname": { text: nix`${config.networking.hostName} runs niri` } },
  },
  system: { stateVersion: "26.11" },
}));

/** alice's home: niri's own options (from the niri flake's modules), typed. */
const home = module.homeManager({ formals: ["config", "pkgs"], ellipsis: true }, ({ config, pkgs }) => ({
  home: { stateVersion: "26.11", packages: [pkgs.ripgrep] },
  programs: {
    niri: {
      settings: {
        input: { keyboard: { xkb: { layout: "fr" } } },
        "prefer-no-csd": true,
      },
    },
    // Read back typed: a boolean option as the condition.
    git: mkIf(config.xdg.enable, { enable: true }),
  },
  xdg: { enable: true, configFile: { "hello.txt": { text: nix`home is ${config.home.homeDirectory}` } } },
}));

export const workstation: MachineProps = {
  system: "x86_64-linux",
  imports: [flakeModules.niri.nixos.niri, flakeModules["home-manager"].nixos["home-manager"], system],
  homes: { [user]: { imports: [home] } },
};
