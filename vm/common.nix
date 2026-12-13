# Base NixOS configuration shared by the two test machines.
#
# It plays the role of "the machine as it was before Alchemy touched it":
# the VM is first booted from exactly this configuration, and every
# `Nix.Machine` deploy builds `this + contributed modules`.
{
  name,
  sshPort,
  lanAddress,
  lanMac,
  lanNet,
}:
{ modulesPath, lib, ... }:
{
  imports = [ (modulesPath + "/virtualisation/qemu-vm.nix") ];

  networking.hostName = name;
  networking.usePredictableInterfaceNames = false;
  networking.useDHCP = false;
  networking.interfaces.eth0.useDHCP = true;
  # Second NIC: a private L2 segment shared by all test VMs.
  networking.interfaces.eth1.ipv4.addresses = [
    {
      address = lanAddress;
      prefixLength = 24;
    }
  ];

  services.openssh.enable = true;
  services.openssh.settings.PermitRootLogin = "prohibit-password";
  users.users.root.openssh.authorizedKeys.keys = [
    (builtins.readFile ../.alchemix/ssh/id_ed25519.pub)
  ];
  # A regular user, for Nix.Home: deployed as alice, never as root.
  users.users.alice = {
    isNormalUser = true;
    openssh.authorizedKeys.keys = [ (builtins.readFile ../.alchemix/ssh/id_ed25519.pub) ];
  };

  # Only accept store paths signed by the deployer's key.
  nix.settings.require-sigs = true;
  nix.settings.trusted-public-keys = [ (builtins.readFile ../.alchemix/nix/signing.pub) ];

  virtualisation = {
    graphics = false;
    memorySize = 1536;
    cores = 2;
    diskSize = 4096;
    # Behave like a remote machine: own Nix store, no host store mount.
    mountHostNixStore = false;
    useNixStoreImage = true;
    writableStore = true;
    writableStoreUseTmpfs = false;
    forwardPorts = [
      {
        from = "host";
        host.port = sshPort;
        guest.port = 22;
      }
    ];
    qemu.options = [
      "-netdev socket,id=lan,${lanNet}"
      "-device virtio-net-pci,netdev=lan,mac=${lanMac}"
    ];
  };

  boot.loader.grub.enable = false;
  documentation.enable = false;
  nix.settings.experimental-features = [ "nix-command" ];
  system.stateVersion = "26.11";
}
