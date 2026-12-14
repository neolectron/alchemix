# Options a flake's exported module (a flake-parts feature, nixosModules.x…)
# declares or imports beyond the pinned trees, evaluated on its own with the
# flake's inputs: types for features no configuration uses yet.
{ flake, cls, name, shape }:
let
  inputs = flake.inputs // { self = flake; };
  attrs = {
    nixos = [ "nixosModules" "modules.nixos" ];
    homeManager = [ "homeModules" "homeManagerModules" "modules.homeManager" ];
    darwin = [ "darwinModules" "modules.darwin" ];
  }.${cls};
  get = a: builtins.foldl' (x: k: if x != null && x ? ${k} then x.${k} else null) flake (builtins.filter builtins.isString (builtins.split "\\." a));
  found = builtins.filter (m: m != null) (map (a: let s = get a; in if s != null && s ? ${name} then s.${name} else null) attrs);
  m = builtins.head found;
  # The flake's own nixpkgs / home-manager when it has them, else the pins.
  nixpkgs = inputs.nixpkgs or (import ../nix/nixpkgs.nix);
  lib = (import nixpkgs { system = "x86_64-linux"; }).lib;
  specialArgs = { inherit inputs; self = flake; };
  options =
    if cls == "nixos" then
      (import "${nixpkgs}/nixos/lib/eval-config.nix" {
        system = null;
        inherit specialArgs;
        modules = [ m { nixpkgs.hostPlatform = "x86_64-linux"; } ];
      }).options
    else if cls == "homeManager" then
      (import "${inputs.home-manager or (import ../nix/home-manager.nix)}/modules" {
        pkgs = import nixpkgs { system = "x86_64-linux"; };
        extraSpecialArgs = specialArgs;
        configuration = { imports = [ m ]; home.username = "x"; home.homeDirectory = "/home/x"; home.stateVersion = "25.11"; };
      }).options
    else
      ((inputs.nix-darwin or inputs.darwin or (builtins.getFlake "github:nix-darwin/nix-darwin/nix-darwin-26.11")).lib.darwinSystem {
        inherit specialArgs;
        modules = [ m { nixpkgs.hostPlatform = "aarch64-darwin"; } ];
      }).options;
in
import ./walk.nix { inherit lib options; shape = builtins.fromJSON (builtins.readFile shape); }
