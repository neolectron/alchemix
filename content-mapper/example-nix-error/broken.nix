{ lib, ... }:
{
  options.services.broken = {
    port = lib.mkOption {
      type = lib.types.prot;
      default = 1;
    };
  };
}
