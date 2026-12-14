# What a flake exports, for the types: package names and module names.
{ flake }:
let
  names = x: if builtins.isAttrs x then builtins.attrNames x else [ ];
in
{
  packages = names (flake.packages.x86_64-linux or { });
  nixos = names (flake.nixosModules or { }) ++ names (flake.modules.nixos or { });
  homeManager =
    names (flake.homeModules or { })
    ++ names (flake.homeManagerModules or { })
    ++ names (flake.modules.homeManager or { });
  darwin = names (flake.darwinModules or { }) ++ names (flake.modules.darwin or { });
  nixosConfigurations = names (flake.nixosConfigurations or { });
  darwinConfigurations = names (flake.darwinConfigurations or { });
  homeConfigurations = names (flake.homeConfigurations or { });
}
