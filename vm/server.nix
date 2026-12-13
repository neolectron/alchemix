import ./common.nix {
  name = "server";
  sshPort = 2201;
  lanAddress = "192.168.77.10";
  lanMac = "52:54:00:77:00:10";
  lanNet = "mcast=230.0.77.1:17710,localaddr=127.0.0.1";
}
