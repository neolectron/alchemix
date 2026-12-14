# A flake whose .nix files were rendered from TypeScript (`tree`), evaluated
# with the original flake's locked inputs. `self` is the original flake (its
# source, revision…) with the outputs replaced by the TypeScript ones.
{ url, tree }:
let
  flake = builtins.getFlake url;
  self = flake // outputs;
  outputs = (import (tree + "/flake.nix")).outputs (flake.inputs // { inherit self; });
in
outputs
