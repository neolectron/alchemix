# nix build -f vm/build.nix server   -> runnable VM booted from the base config
{
  server = (import ../nix/machine.nix { configuration = ./server.nix; }).config.system.build.vm;
  laptop = (import ../nix/machine.nix { configuration = ./laptop.nix; }).config.system.build.vm;
}
