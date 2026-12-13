# Claude Code wired to an inference endpoint another machine serves.
#
# `baseUrl` comes from the proxy resource's output, so Alchemy deploys the
# proxy's machine before this one.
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
    environment.systemPackages = [
      claude
      pkgs.curl
    ];
    environment.etc."alchemix/inference.json".text = builtins.toJSON { inherit (cfg) baseUrl; };
  };
}
