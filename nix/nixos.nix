# A NixOS machine: its base configuration plus the modules Alchemy
# resources contributed to it. Evaluates to the system toplevel.
{
  configuration,
  modules ? [ ],
  system ? "x86_64-linux",
  nixpkgs ? import ./nixpkgs.nix,
  attr ? "toplevel",
}:
(import "${nixpkgs}/nixos" {
  inherit system;
  configuration.imports = [ configuration ] ++ modules;
}).config.system.build.${attr}
