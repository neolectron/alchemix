import ./common.nix {
  name = "laptop";
  sshPort = 2202;
  lanAddress = "192.168.77.11";
  lanMac = "52:54:00:77:00:11";
  lanNet = "connect=127.0.0.1:17710";
}
