# Options a flake's configuration has beyond the pinned ones (`shape`): the
# options of its own and third-party modules (niri, nixvim…), from the
# configuration itself. `part = "users"` walks its home-manager users.
#
# `at` (a JSON list of names) and `only` narrow the walk to one group, or one
# entry of it, and wrap the result back at its place in the tree; with
# `names = true`, the names inside that group. generate.mjs uses them to walk
# a configuration piece by piece when an option fails in a way `tryEval`
# can't catch (an invalid regular expression, an infinite recursion…).
{ flake, kind, name, part ? "system", shape, at ? "[]", only ? null, names ? false }:
let

  attr = { nixos = "nixosConfigurations"; darwin = "darwinConfigurations"; home = "homeConfigurations"; }.${kind};
  c = flake.${attr}.${name};
  lib = c.pkgs.lib;
  sh = builtins.fromJSON (builtins.readFile shape);
  path = builtins.fromJSON at;
  users = (c.options.home-manager.users.valueMeta.attrs or { });
  # The shape of the same group, or null when the pinned trees don't have it.
  shapeAt = builtins.foldl' (s: n: if s == null then null else s.${n}.g or null) sh path;
  wrap = tree: if tree == { } then { } else lib.foldr (n: t: { ${n}.g = t; }) tree path;
  pick = opts: if only == null then opts else lib.getAttrs [ only ] opts;
  walk = options:
    let
      group = lib.attrByPath path { } options;
    in
    if names then
      if lib.isOption group then [ ] else builtins.attrNames (removeAttrs group [ "_module" ])
    else
      wrap (import ./walk.nix { inherit lib; options = pick group; shape = shapeAt; });
in
if part == "users" then
  if names then
    lib.unique (lib.concatMap (m: walk m.configuration.options) (builtins.attrValues users))
  else
    lib.mapAttrs (u: m: walk m.configuration.options) users
else
  walk c.options
