/**
 * neolectron/nixfiles' `hosts/frostbit/default.nix`, in TypeScript.
 *
 * The features are your flake's modules, used as they are; what this file
 * replaces is the host composition: which features, the user, the
 * home-manager wiring. Feature names are checked against what the flake
 * exports (generated/flakes.ts), so a typo is a type error, not an assert.
 */
import type { FlakeModules } from "../generated/flakes.ts";
import type { MachineProps } from "../src/Machine.ts";
import { features as imported } from "../features/nixfiles/index.ts";
import { type FlakeModule, flakeInput, flakeModules } from "../src/nix.ts";

const nixfiles = flakeModules.nixfiles;
type Feature = keyof FlakeModules["nixfiles"]["nixos"] | keyof FlakeModules["nixfiles"]["homeManager"];

// Each name enables the feature's NixOS half and/or its Home Manager half,
// whichever its module file defines.
export const features = [
  // This machine
  "frostbit-desktop", "frostbit-hardware", "frostbit-peripherals", "frostbit-boot",
  "frostbit-networking", "frostbit-audio-interface", "frostbit-keybinds",
  "frostbit-rebuild-authorization", "frostbit-streamdeck",
  // System
  "nix", "locale", "graphics", "hardware-diagnostics", "sound", "wsl-mount",
  // Desktop
  "niri", "noctalia", "vicinae", "dolphin", "plasma-system-monitor",
  // Apps
  "utility-apps", "chrome", "discord", "gologin", "paper", "bitwarden", "gparted",
  "streamdeck", "wifi-audio-streaming", "android-phone",
  // Media
  "obs", "spotify", "spotifast", "chataigne", "tuyau", "music-prod", "soundcraft", "media-stack",
  // Gaming
  "steam", "game-launchers", "curseforge", "wine", "sunshine",
  // Development
  "terminal", "coding", "zed", "nixvim", "codex-desktop", "keep-awake", "agent-skills", "humanlayer",
] as const satisfies ReadonlyArray<Feature>;

/**
 * Features in TypeScript (features/nixfiles/, from `pnpm import nixfiles`).
 * They take the place of the flake's module at the same position, so list
 * options (home.packages…) merge in the same order.
 */
type Ported = { nixos?: FlakeModule<"nixos">; homeManager?: FlakeModule<"homeManager"> };
export const ported: Partial<Record<Feature, Ported>> = Object.fromEntries(
  features.map((f) => [
    f,
    {
      ...(f in imported.nixos ? { nixos: (imported.nixos as Record<string, FlakeModule<"nixos">>)[f] } : {}),
      ...(f in imported.homeManager ? { homeManager: (imported.homeManager as Record<string, FlakeModule<"homeManager">>)[f] } : {}),
    },
  ]),
);

const halves = <C extends "nixos" | "homeManager">(
  cls: C,
  ns: Record<string, FlakeModule<C>>,
  use: Partial<Record<Feature, Ported>>,
) =>
  features.flatMap((f) => {
    const own = use[f]?.[cls] as FlakeModule<C> | undefined;
    return own ? [own] : f in ns ? [ns[f]!] : [];
  });

const username = "neolectron";

/** frostbit; `use` picks which features come from TypeScript (default: all ported). */
export const frostbit = (use: Partial<Record<Feature, Ported>> = ported): MachineProps => ({
  system: "x86_64-linux",
  // Your flake's nixpkgs and lib.nixosSystem: same pins, same version suffix.
  nixpkgs: flakeInput("nixfiles-nixpkgs"),
  imports: [
    flakeModules["nix-index-database"].nixos["nix-index"],
    flakeModules["home-manager"].nixos["home-manager"],
    ...halves("nixos", nixfiles.nixos, use),
  ],
  config: {
    users: {
      users: {
        [username]: {
          isNormalUser: true,
          description: "neolectron",
          extraGroups: ["networkmanager", "wheel", "input"],
        },
      },
    },
    system: { stateVersion: "25.11" },
    "home-manager": {
      useGlobalPkgs: true,
      useUserPackages: true,
      backupFileExtension: "backup",
      sharedModules: [flakeModules["nix-index-database"].homeManager["nix-index"]],
    },
  },
  homes: {
    [username]: {
      imports: halves("homeManager", nixfiles.homeManager, use),
      config: {
        home: { username, homeDirectory: `/home/${username}`, stateVersion: "25.11" },
        // Root's nix.gc does not expire per-user Home Manager generations
        services: { "home-manager": { autoExpire: { enable: true, frequency: "weekly", timestamp: "-14 days" } } },
        programs: {
          bash: { enable: true },
          direnv: { config: { global: { hide_env_diff: true } } },
          "nix-index-database": { comma: { enable: true } },
        },
      },
    },
  },
});
