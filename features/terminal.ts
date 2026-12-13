/**
 * The home-manager half of neolectron/nixfiles' modules/dev/terminal.nix,
 * written in TypeScript. Every key and value below is typed from
 * home-manager's own option declarations (generated/home.ts), and every
 * package from nixpkgs or a locked flake (generated/packages.ts, flakes.ts).
 */
import { greet, lsTree } from "./packages.ts";
import { flakes, getExe, mkDefault, mkOrder, nix, pkgs, type HomeConfig } from "../src/index.ts";

export const terminal = (home: string): HomeConfig => ({
  home: {
    sessionPath: [`${home}/.local/bin`],
    packages: [flakes.zerofetch.default, pkgs.eza, pkgs.p7zip, greet, lsTree],
  },
  programs: {
    tmux: {
      enable: true,
      shortcut: mkDefault("t"),
      baseIndex: mkDefault(1),
      keyMode: mkDefault("vi"),
      mouse: mkDefault(true),
      historyLimit: mkDefault(50000),
      escapeTime: mkDefault(0),
      extraConfig: mkDefault("set -g renumber-windows on\nset -g status-position bottom\n"),
    },
    zsh: {
      enable: true,
      enableCompletion: true,
      autosuggestion: { enable: mkDefault(true) },
      syntaxHighlighting: { enable: mkDefault(true) },
      history: { size: mkDefault(10000), save: mkDefault(10000), share: mkDefault(true) },
      historySubstringSearch: { enable: mkDefault(true) },
      // Not mkDefault (as in nixfiles): home-manager sets programs.zsh.shellAliases
      // from home.shellAliases at normal priority, which silently beats mkDefault.
      shellAliases: { ll: "eza -la", la: "eza -a" },
      initContent: mkOrder(1500, nix`if [[ -o interactive ]]; then ${getExe(flakes.zerofetch.default)}; fi\n`),
    },
    fzf: { enable: true, enableZshIntegration: mkDefault(true) },
    starship: {
      enable: true,
      enableZshIntegration: mkDefault(true),
      settings: mkDefault({
        character: { success_symbol: "[➜](bold green)", error_symbol: "[✗](bold red)" },
        directory: { truncation_length: 3, truncate_to_repo: true },
      }),
    },
    zoxide: { enable: true, enableZshIntegration: mkDefault(true), options: mkDefault(["--cmd cd"]) },
  },
});
