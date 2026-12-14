# A configuration a flake already defines (nixosConfigurations.X,
# darwinConfigurations.X, homeConfigurations.X), used as it is. Modules that
# Alchemy resources bind are added with `extendModules`; with none, this is
# exactly the flake's own output.
{
  configuration,
  kind,
  modules ? [ ],
}:
let
  c = if modules == [ ] then configuration else configuration.extendModules { inherit modules; };
in
if kind == "home" then c.activationPackage else c.config.system.build.toplevel
