# CLIProxyAPI, as Alchemy deploys it.
#
# An ordinary NixOS module. Its `options.alchemix.cliproxy` are the inputs of
# the `Nix.CLIProxyAPI` resource: TypeScript reads their types from this file
# (nix-content-mapper), and the provider sets them as config values.
{ config, lib, ... }:
let
  cfg = config.alchemix.cliproxy;
in
{
  _class = "nixos";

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

  config = {
    services.cliproxyapi = {
      enable = true;
      openFirewall = true;
      settings = {
        server.host = "0.0.0.0";
        server.port = cfg.port;
        access.api-keys = [ { _secret = cfg.apiKeyFile; } ];
      };
    };
  };
}
