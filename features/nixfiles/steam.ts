// nixfiles modules/gaming/steam.nix (NixOS half), in TypeScript.
import { nixosModule, override, pkgs } from "../../src/nix.ts";

export const steam = nixosModule("steam", {
  programs: {
    steam: {
      enable: true,
      remotePlay: { openFirewall: true },
      localNetworkGameTransfers: { openFirewall: true },
      protontricks: { enable: true },
      extraCompatPackages: [pkgs["proton-ge-bin"]],
      package: override(pkgs.steam, {
        // Remote Play on Wayland only captures the screen through PipeWire.
        extraArgs: "-pipewire",
        // pressure-vessel only looks for GBM backends next to libgbm.
        extraEnv: { GBM_BACKENDS_PATH: "/run/opengl-driver/lib/gbm:/run/opengl-driver-32/lib/gbm" },
      }),
    },
    gamescope: { enable: true, capSysNice: true },
    gamemode: { enable: true },
  },
  environment: { systemPackages: [pkgs["dolphin-emu"], pkgs.mgba] },
});
