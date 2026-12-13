# Evaluate a NixOS-style module's option declarations (only), returning a
# JSON-friendly tree. `config` is never forced, so `pkgs` can be a stub.
{
  file,
  nixpkgs ? <nixpkgs>,
}:
let
  lib = import (nixpkgs + "/lib");
  eval = lib.evalModules {
    modules = [
      file
      { _module.check = false; _module.args.pkgs = throw "pkgs is not available while extracting options"; }
    ];
  };
  typeOf = t:
    let
      name = t.name or "unknown";
      nested = t.nestedTypes or { };
    in
    { inherit name; description = t.description or name; }
    // lib.optionalAttrs (name == "enum") { values = t.functor.payload.values or [ ]; }
    // lib.optionalAttrs (nested ? elemType) { elemType = typeOf nested.elemType; }
    // lib.optionalAttrs (name == "either") { left = typeOf nested.left; right = typeOf nested.right; }
    // lib.optionalAttrs (name == "submodule") { options = walk (t.getSubOptions [ ]); };
  walk = opts:
    lib.mapAttrs
      (n: v:
        if lib.isOption v then {
          kind = "option";
          type = typeOf v.type;
          hasDefault = v ? default;
          description = if v ? description && builtins.isString v.description then v.description else null;
          positions = map (p: { inherit (p) line column; file = toString p.file; }) (v.declarationPositions or [ ]);
        } else if builtins.isAttrs v then { kind = "group"; children = walk v; } else { kind = "unknown"; })
      (removeAttrs opts [ "_module" ]);
in
walk eval.options
