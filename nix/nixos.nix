# A NixOS machine: its base configuration plus the modules Alchemy
# resources contributed to it. Evaluates to the system toplevel.
#
# `nixpkgs` is either a source tree (import "${nixpkgs}/nixos") or a flake,
# in which case `nixpkgs.lib.nixosSystem` is used, exactly as a flake's
# nixosConfigurations would (same version suffix, same registry pins). With
# a flake, the platform comes from the configuration (nixpkgs.hostPlatform).
{
  configuration ? { },
  modules ? [ ],
  system ? "x86_64-linux",
  nixpkgs ? import ./nixpkgs.nix,
  attr ? "toplevel",
  # A function of the evaluated config, instead of the toplevel (tests read
  # option values with it).
  select ? null,
}:
let
  eval =
    if nixpkgs ? lib.nixosSystem then
      nixpkgs.lib.nixosSystem { modules = [ configuration ] ++ modules; }
    else
      import "${nixpkgs}/nixos" {
        inherit system;
        configuration.imports = [ configuration ] ++ modules;
      };
in
if select != null then select eval.config else eval.config.system.build.${attr}
