# Dumps an option tree (home-manager, NixOS or nix-darwin) as JSON:
# each option's type tree and first description line. Only declarations are
# read; no configuration is evaluated.
{ which, system ? "x86_64-linux", extraModules ? [ ] }:
let
  nixpkgs = import ../nix/nixpkgs.nix;
  pkgs = import nixpkgs { inherit system; };
  lib = pkgs.lib;
  options =
    if which == "home" then
      (import "${import ../nix/home-manager.nix}/modules" {
        inherit pkgs;
        configuration = {
          imports = extraModules;
          home.username = "x";
          home.homeDirectory = "/home/x";
          home.stateVersion = "26.11";
        };
      }).options
    else if which == "darwin" then
      (import (import ../nix/nix-darwin.nix) {
        inherit nixpkgs system;
        configuration = { imports = extraModules; system.stateVersion = 6; };
      }).options
    else
      (import "${nixpkgs}/nixos" {
        inherit system;
        configuration = { imports = extraModules; system.stateVersion = "26.11"; };
      }).options;
  safe = x: let r = builtins.tryEval x; in if r.success then r.value else null;
  # tryEval is shallow: a submodule's tree can throw later, when serialized.
  safeDeep = x: let r = builtins.tryEval (builtins.deepSeq x x); in if r.success then r.value else null;
  firstLine = d:
    let s = if builtins.isString d then d else if builtins.isAttrs d && builtins.isString (d.text or null) then d.text else null;
    in if s == null then null else builtins.head (lib.splitString "\n" (lib.trim s));
  scalar = v: if builtins.isString v || builtins.isInt v || builtins.isBool v then v else null;
  typeOf = depth: t:
    let
      r = safeDeep (typeOf' depth t);
    in
    if r == null then { name = "unknown"; } else r;
  typeOf' = depth: t:
    let
      name = t.name or "unknown";
      nested = t.nestedTypes or { };
    in
    if depth > 8 then { name = "deep"; } else
    { inherit name; }
    // lib.optionalAttrs (name == "enum") { values = safe (map scalar (t.functor.payload.values or [ ])); }
    // lib.optionalAttrs (nested ? elemType) { elemType = typeOf (depth + 1) nested.elemType; }
    // lib.optionalAttrs (nested ? left) { left = typeOf (depth + 1) nested.left; right = typeOf (depth + 1) nested.right; }
    // lib.optionalAttrs (nested ? coercedType) { left = typeOf (depth + 1) nested.coercedType; right = typeOf (depth + 1) nested.finalType; }
    // lib.optionalAttrs (name == "submodule") {
      options = safeDeep (walk (depth + 1) (t.getSubOptions [ ]));
      freeform = safe (if nested ? freeformType then typeOf (depth + 1) nested.freeformType else null);
    };
  walk = depth: opts:
    lib.mapAttrs (
      n: v:
      if lib.isOption v then
        { o = 1; t = safe (typeOf depth v.type); desc = safe (firstLine (v.description or null)); }
      else if builtins.isAttrs v && depth < 14 then
        { g = safe (walk (depth + 1) v); }
      else
        { u = 1; }
    ) (removeAttrs opts [ "_module" ]);
in
walk 0 options
