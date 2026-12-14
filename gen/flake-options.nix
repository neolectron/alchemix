# Options a flake's configuration has beyond the pinned ones (`shape`): the
# options of its own and third-party modules (niri, nixvim…), from the
# configuration itself. `part = "users"` walks its home-manager users.
{ flake, kind, name, part ? "system", shape }:
let

  attr = { nixos = "nixosConfigurations"; darwin = "darwinConfigurations"; home = "homeConfigurations"; }.${kind};
  c = flake.${attr}.${name};
  lib = c.pkgs.lib;
  sh = builtins.fromJSON (builtins.readFile shape);
  walk = options: import ./walk.nix { inherit lib options; shape = sh; };
  users = (c.options.home-manager.users.valueMeta.attrs or { });
in
if part == "users" then
  lib.mapAttrs (u: m: walk m.configuration.options) users
else
  walk c.options
