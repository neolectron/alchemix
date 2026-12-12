# Claude Code wired to an inference endpoint that another machine serves.
#
# `baseUrl` comes from the proxy resource's output, so this module cannot be
# built before the proxy's machine is deployed: Alchemy orders it.
{
  baseUrl,
  secretFiles,
}:
{ pkgs, lib, ... }:
let
  claude = pkgs.writeShellScriptBin "claude" ''
    export ANTHROPIC_BASE_URL=${lib.escapeShellArg baseUrl}
    export ANTHROPIC_AUTH_TOKEN="$(cat ${lib.escapeShellArg secretFiles.apiKey})"
    exec ${lib.getExe pkgs.claude-code} "$@"
  '';
in
{
  nixpkgs.config.allowUnfreePredicate = pkg: lib.getName pkg == "claude-code";
  environment.systemPackages = [
    claude
    pkgs.curl
  ];
  environment.etc."alchemix/inference.json".text = builtins.toJSON { inherit baseUrl; };
}
