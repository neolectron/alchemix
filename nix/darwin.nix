# A Mac managed by nix-darwin: its base configuration plus the modules
# Alchemy resources contributed to it. Evaluates to the system toplevel.
{
  configuration,
  modules ? [ ],
  system ? "aarch64-darwin",
  nixpkgs ? import ./nixpkgs.nix,
  nix-darwin ? import ./nix-darwin.nix,
}:
(import nix-darwin {
  inherit nixpkgs system;
  configuration.imports = [ configuration ] ++ modules;
}).system
