# Every top-level nixpkgs attribute: derivations ("d") with their version
# and one-line description, and package sets ("s", python3Packages…).
{ system ? "x86_64-linux" }:
let
  pkgs = import (import ../nix/nixpkgs.nix) {
    inherit system;
    config = { allowAliases = false; allowUnfree = true; };
  };
  try = x: let r = builtins.tryEval x; in if r.success then r.value else null;
  str = x: let v = try x; in if builtins.isString v then v else null;
  info = v:
    let k = try (
      if builtins.isAttrs v then
        (if (v.type or null) == "derivation" then "d" else if v ? recurseForDerivations then "s" else "o")
      else "o");
    in
    if k == "d" then { k = "d"; v = str (v.version or null); d = str (v.meta.description or null); }
    else { k = if k == null then "e" else k; };
in
builtins.mapAttrs (n: v: info v) pkgs
