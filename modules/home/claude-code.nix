# Claude Code for one user, wired to an inference endpoint another machine
# (or this one) serves. A home-manager module: the same file works on NixOS,
# on a Mac, and on any Linux with Nix.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.alchemix.claudeCode;
  claude = pkgs.writeShellScriptBin "claude" ''
    export ANTHROPIC_BASE_URL=${lib.escapeShellArg cfg.baseUrl}
    export ANTHROPIC_AUTH_TOKEN="$(cat ${lib.escapeShellArg cfg.apiKeyFile})"
    exec ${lib.getExe pkgs.claude-code} "$@"
  '';
in
{
  _class = "homeManager";

  options.alchemix.claudeCode = {
    baseUrl = lib.mkOption {
      type = lib.types.str;
      description = "Base URL of an Anthropic-compatible API.";
    };
    apiKeyFile = lib.mkOption {
      type = lib.types.str;
      description = "File holding the API key. A secret: Alchemy writes it outside the Nix store.";
    };
  };

  config = {
    nixpkgs.config.allowUnfreePredicate = pkg: lib.getName pkg == "claude-code";
    home.packages = [
      claude
      pkgs.curl
    ];
    xdg.configFile."alchemix/inference.json".text = builtins.toJSON { inherit (cfg) baseUrl; };
  };
}
