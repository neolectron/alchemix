# CLIProxyAPI on the machine it is deployed to.
#
# Called with the arguments its Alchemy resource passes (JSON), returns an
# ordinary NixOS module. `secretFiles` are paths Alchemy wrote on the machine
# outside the Nix store, so the API key never lands in /nix/store.
{
  port,
  secretFiles,
}:
{ ... }:
{
  services.cliproxyapi = {
    enable = true;
    openFirewall = true;
    settings = {
      server.host = "0.0.0.0";
      server.port = port;
      access.api-keys = [ { _secret = secretFiles.apiKey; } ];
    };
  };
}
