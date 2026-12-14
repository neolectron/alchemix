# Which file defines which `flake.modules.<class>.<name>`, in definition
# order (the order flake-parts merges them in).
{ url }:
let
  fp = import ./flake-parts.nix { inherit url; };
  src = toString fp.flake.outPath;
  rel = f: let n = builtins.stringLength src; in if builtins.substring 0 n f == src then builtins.substring (n + 1) (-1) f else f;
  # The order flake-parts really merges a feature's definitions in, read from
  # the feature itself: { imports = [ { imports = [ { _file = "<file>, via
  # option …"; } … ]; } ]; }.
  fileOf = f: rel (builtins.head (builtins.split ", via option " f));
  order = builtins.mapAttrs (
    cls:
    builtins.mapAttrs (
      name: m:
      let
        v = if builtins.isFunction m then m { } else m;
      in
      map (d: fileOf d._file) (builtins.head v.imports).imports
    )
  ) (fp.config.flake.modules or { });
in
{
  inherit src order;
  files = builtins.concatMap (
    d:
    if d.value ? modules then
      [
        {
          file = rel d.file;
          path = d.file;
          features = builtins.mapAttrs (cls: v: builtins.attrNames v) d.value.modules;
        }
      ]
    else
      [ ]
  ) fp.options.flake.definitionsWithLocations;
}
