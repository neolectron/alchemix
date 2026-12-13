# A standalone home-manager home: an optional base module plus the modules
# Alchemy resources contributed to it. Evaluates to the generation that
# `activate` switches to.
{
  configuration ? { },
  modules ? [ ],
  system,
  username,
  homeDirectory,
  nixpkgs ? import ./nixpkgs.nix,
  home-manager ? import ./home-manager.nix,
}:
(import "${home-manager}/modules" {
  pkgs = import nixpkgs { inherit system; };
  configuration =
    { lib, ... }:
    {
      imports = [ configuration ] ++ modules;
      home = {
        inherit username homeDirectory;
        stateVersion = lib.mkDefault "26.11";
      };
    };
}).activationPackage
