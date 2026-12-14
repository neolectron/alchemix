# The flake's outputs, re-evaluated with its `flake.modules` definitions
# replaced by `features` (a file rendered from the TypeScript features:
# `{ <class>.<name> = [ def … ]; }`). Hosts are untouched: every
# configuration now builds from the TypeScript features.
{ url, features }:
let
  flake = builtins.getFlake url;
  fp = flake.inputs.flake-parts;
  override =
    { lib, ... }:
    {
      flake.modules = lib.mapAttrs (
        cls: lib.mapAttrs (name: defs: lib.mkMerge (map lib.mkForce defs))
      ) (import features);
    };
  patched = fp // {
    lib = fp.lib // {
      mkFlake = args: module: fp.lib.mkFlake args { imports = [ module override ]; };
    };
  };
  self = flake // outputs;
  outputs = (import (flake.outPath + "/flake.nix")).outputs (flake.inputs // { inherit self; flake-parts = patched; });
in
outputs
