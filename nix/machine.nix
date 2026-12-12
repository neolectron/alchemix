# Evaluates one machine: its base configuration plus the modules that
# Alchemy resources contributed to it.
{
  configuration,
  modules ? [ ],
  system ? "x86_64-linux",
  nixpkgs ? import ./nixpkgs.nix,
}:
import "${nixpkgs}/nixos" {
  inherit system;
  configuration = {
    imports = [ configuration ] ++ modules;
  };
}
