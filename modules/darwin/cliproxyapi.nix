# CLIProxyAPI on a Mac, as a launchd daemon. Same options as
# modules/nixos/cliproxyapi.nix, so `Nix.CLIProxyAPI` works on both.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.alchemix.cliproxy;
  stateDir = "/var/lib/cliproxyapi";
in
{
  _class = "darwin";

  options.alchemix.cliproxy = {
    port = lib.mkOption {
      type = lib.types.port;
      default = 8317;
      description = "Port the proxy listens on, on every interface.";
    };
    apiKeyFile = lib.mkOption {
      type = lib.types.str;
      description = "File holding the API key clients must send. A secret: Alchemy writes it outside the Nix store.";
    };
  };

  config.launchd.daemons.cliproxyapi = {
    # The key is read at start, so config.yaml (with the key) never reaches the store.
    script = ''
      umask 077
      mkdir -p ${stateDir}
      cat > ${stateDir}/config.yaml <<YAML
      server:
        host: "0.0.0.0"
        port: ${toString cfg.port}
      oauth:
        auth-dir: ${stateDir}
      access:
        api-keys:
          - "$(cat ${lib.escapeShellArg cfg.apiKeyFile})"
      YAML
      exec ${lib.getExe pkgs.cliproxyapi} -config ${stateDir}/config.yaml
    '';
    serviceConfig = {
      KeepAlive = true;
      RunAtLoad = true;
      StandardErrorPath = "/var/log/cliproxyapi.log";
    };
  };
}
