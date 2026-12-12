{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption mkEnableOption mkIf types;
  cfg = config.services.cliproxy;
in
{
  options.services.cliproxy = {
    enable = mkEnableOption "the CLIProxyAPI server";

    port = mkOption {
      type = types.port;
      default = 8317;
      description = "TCP port the proxy listens on.";
    };

    host = mkOption {
      type = types.str;
      default = "127.0.0.1";
      description = "Address to bind.";
    };

    logLevel = mkOption {
      type = types.enum [ "debug" "info" "warn" "error" ];
      default = "info";
    };

    apiKeys = mkOption {
      type = types.listOf types.str;
      description = "Client API keys accepted by the proxy (required, no default).";
    };

    extraEnv = mkOption {
      type = types.attrsOf types.str;
      default = { };
    };

    dataDir = mkOption {
      type = types.nullOr types.path;
      default = null;
    };
  };

  config = mkIf cfg.enable {
    systemd.services.cliproxy = {
      wantedBy = [ "multi-user.target" ];
      environment = cfg.extraEnv;
      serviceConfig.ExecStart = "${pkgs.hello}/bin/hello --port ${toString cfg.port}";
    };
  };
}
