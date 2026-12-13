// nixfiles modules/apps/utility-apps.nix (Home Manager half), in TypeScript.
import { homeModule, pkgs } from "../../src/nix.ts";

export const utilityApps = homeModule("utility-apps", {
  home: {
    packages: [
      pkgs.obsidian,
      pkgs["pi-coding-agent"],
      pkgs.qdirstat,
      pkgs.dust,
      pkgs.libation,
      pkgs["losslesscut-bin"],
      pkgs.vlc,
      pkgs["wl-clipboard"],
      pkgs.zip,
    ],
    file: { "Cabinet/.keep": { text: "" } },
  },
});
