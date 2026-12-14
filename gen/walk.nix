# Walks an option tree to JSON: each option's type tree and first
# description line. With `shape` (the tree of another walk: names only),
# only what `shape` lacks is walked: options added by a flake's own modules.
{ lib, options, shape ? null }:
let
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
  walk = depth: opts: walkIn depth null opts;
  # `sh`: the same group in `shape`, or null.
  walkIn = depth: sh: opts:
    lib.filterAttrs (n: v: v != null) (
      lib.mapAttrs (
        n: v:
        let
          s = if sh == null then null else sh.${n} or null;
          r = builtins.tryEval (lib.isOption v);
          isOpt = r.success && r.value;
        in
        if s != null && (isOpt || !(s ? g)) then
          null
        else if isOpt then
          { o = 1; t = safe (typeOf depth v.type); desc = safe (firstLine (v.description or null)); }
        else if builtins.isAttrs v && depth < 14 then
          let
            g = safe (walkIn (depth + 1) (if s == null then null else s.g) v);
          in
          if s != null && (g == null || g == { }) then null else { inherit g; }
        else if s != null then
          null
        else
          { u = 1; }
      ) (removeAttrs opts [ "_module" ])
    );
in
walkIn 0 shape options
