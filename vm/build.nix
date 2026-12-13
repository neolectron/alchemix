# nix build -f vm/build.nix server   -> runnable VM booted from the base config
{
  server = import ../nix/nixos.nix {
    configuration = ./server.nix;
    attr = "vm";
  };
  laptop = import ../nix/nixos.nix {
    configuration = ./laptop.nix;
    attr = "vm";
  };
}
