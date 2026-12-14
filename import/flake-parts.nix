# Re-evaluates a flake-parts flake with `debug = true` to reach what its
# outputs hide: flake-parts' own `config`/`options` and the module arguments
# every flake-parts module was called with. Same inputs (the flake's lock),
# so the values are the ones the real outputs were built from.
{ url }:
let
  flake = builtins.getFlake url;
  src = flake.outPath;
  fp = flake.inputs.flake-parts;
  patched = fp // {
    lib = fp.lib // {
      mkFlake = args: module: fp.lib.mkFlake args { imports = [ module ]; debug = true; };
    };
  };
  outputs = (import (src + "/flake.nix")).outputs (flake.inputs // { self = flake; flake-parts = patched; });
in
{
  inherit flake outputs;
  inherit (outputs.debug) config options;
  # Arguments of a flake-parts module: module args plus the special ones.
  args = outputs.debug.config._module.args // {
    inherit (outputs.debug) config options;
    inputs = flake.inputs // { self = flake; };
    self = flake;
    # The module system passes these outside _module.args; flake-parts takes
    # lib from its nixpkgs-lib input (which a flake may make follow nixpkgs).
    lib = fp.inputs.nixpkgs-lib.lib;
    flake-parts-lib = fp.lib;
  };
}
