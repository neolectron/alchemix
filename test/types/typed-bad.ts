// Mistakes typed modules catch (test/scratch.test.ts checks each line).
import { NixOS } from "../../src/Machine.ts";
import { mkDefault, mkIf, mkMerge, module, raw } from "../../src/nix.ts";

export const a = module.home(({ config, pkgs }) => ({
  // A niri option (types from the niri flake's own modules), misspelled.
  programs: { niri: { settigs: {} } },
  // A home-manager option read back, misspelled.
  xdg: { configFile: { x: { text: config.home.homeDirectorz } } },
  // A string read where a boolean goes.
  services: { "ssh-agent": { enable: config.home.homeDirectory } },
  // A package that doesn't exist.
  home: { packages: [pkgs.ghosttyy] },
}));

export const b = module.nixos(() => ({
  // The wrong type, through mkDefault.
  networking: { networkmanager: { enable: mkDefault("yes") } },
  // A typo deep inside mkMerge [ mkIf … ].
  config: mkMerge([mkIf(raw("c"), { programs: { git: { enabel: true } } })]),
}));

export const c = module.home(() => ({
  // Not one of the enum's values.
  programs: { tmux: { keyMode: mkDefault("vim") } },
}));

// A home-manager module where a NixOS machine takes NixOS modules.
export const d = NixOS("x", { imports: [c] });
