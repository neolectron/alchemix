# Dumps an option tree (home-manager, NixOS or nix-darwin) as JSON:
# each option's type tree and first description line. Only declarations are
# read; no configuration is evaluated.
{ which, system ? "x86_64-linux" }:
let
  nixpkgs = import ../nix/nixpkgs.nix;
  pkgs = import nixpkgs { inherit system; };
  lib = pkgs.lib;
  options =
    if which == "home" then
      (import "${import ../nix/home-manager.nix}/modules" {
        inherit pkgs;
        configuration = {
          home.username = "x";
          home.homeDirectory = "/home/x";
          home.stateVersion = "26.11";
        };
      }).options
    else if which == "darwin" then
      (import (import ../nix/nix-darwin.nix) {
        inherit nixpkgs system;
        configuration = { system.stateVersion = 6; };
      }).options
    else
      (import "${nixpkgs}/nixos" {
        inherit system;
        configuration = { system.stateVersion = "26.11"; };
      }).options;
in
import ./walk.nix { inherit lib options; }
