/**
 * A workstation written from scratch in TypeScript: no .nix file, nothing
 * imported. Options are typed from nixpkgs / home-manager (pinned) and from
 * the flakes in gen/flakes.json (niri here), never from an existing config.
 */
import type { MachineProps } from "../src/Machine.ts";
import { flakeModules, mkDefault, mkIf, module, nix } from "../src/nix.ts";

/** The machine itself: boot and disks. */
export const hardware = module.nixos(() => ({
  boot: { loader: { "systemd-boot": { enable: true } } },
  fileSystems: { "/": { device: "/dev/disk/by-label/nixos", fsType: "ext4" } },
}));

/** niri, system side. Options come from the niri flake's own module. */
export const desktop = module.nixos(({ config, pkgs }) => ({
  imports: [flakeModules.niri.nixos.niri],
  networking: { networkmanager: { enable: mkDefault(true) } },
  // niri from nixpkgs (niri-flake's own build pins another nixpkgs).
  programs: { niri: { enable: true, package: pkgs.niri } },
  environment: {
    systemPackages: [pkgs.ghostty, pkgs.eza],
    etc: { "workstation/hostname": { text: nix`${config.networking.hostName} runs niri` } },
  },
}));

/** A user's shell and niri settings, typed from home-manager and niri. */
export const shell = module.home(({ config, pkgs }) => ({
  home: { packages: [pkgs.ripgrep] },
  programs: {
    niri: { settings: { input: { keyboard: { xkb: { layout: "fr" } } }, "prefer-no-csd": true } },
    // Read back typed: a boolean option as the condition.
    git: mkIf(config.xdg.enable, { enable: true }),
  },
  xdg: { enable: true, configFile: { "hello.txt": { text: nix`home is ${config.home.homeDirectory}` } } },
}));

export const workstation: MachineProps = {
  system: "x86_64-linux",
  imports: [hardware, desktop],
  config: {
    networking: { hostName: "workstation" },
    users: { users: { alice: { isNormalUser: true, extraGroups: ["wheel", "networkmanager"] } } },
    system: { stateVersion: "26.11" },
  },
  homes: { alice: [shell] },
};
