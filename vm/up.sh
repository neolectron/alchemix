#!/usr/bin/env bash
# Boots the two throwaway NixOS VMs ("server" and "laptop") from their base
# configuration, with fresh disks. They stand in for real remote machines:
# own Nix store, reachable over SSH on 127.0.0.1:2201 / :2202, and a private
# 192.168.77.0/24 link between them.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .alchemix/vms .alchemix/ssh
[ -f .alchemix/ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C alchemix-test -f .alchemix/ssh/id_ed25519
mkdir -p .alchemix/nix
if [ ! -f .alchemix/nix/signing.sec ]; then
  nix key generate-secret --key-name alchemix-1 >.alchemix/nix/signing.sec
  chmod 600 .alchemix/nix/signing.sec
fi
nix key convert-secret-to-public <.alchemix/nix/signing.sec | tr -d '\n' >.alchemix/nix/signing.pub
nix build -f vm/build.nix server --out-link .alchemix/vms/server
nix build -f vm/build.nix laptop --out-link .alchemix/vms/laptop
if pgrep -f 'qemu-system.*-name (server|laptop)' >/dev/null; then
  echo "test VMs already running; run vm/down.sh first" >&2
  exit 1
fi
rm -f .alchemix/vms/*.qcow2
for m in server laptop; do
  (cd .alchemix/vms && NIX_DISK_IMAGE="$PWD/$m.qcow2" setsid -f "./$m/bin/run-$m-vm" \
    </dev/null >"$m.log" 2>&1 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-)
done
for port in 2201 2202; do
  for _ in $(seq 120); do
    ssh -n -q -i .alchemix/ssh/id_ed25519 -p "$port" -o StrictHostKeyChecking=no \
      -o UserKnownHostsFile=/dev/null -o ConnectTimeout=2 root@127.0.0.1 true && break
    sleep 2
  done
done
# Record each VM's SSH host key; the stack pins it (ssh.hostKey). Fresh
# VMs get fresh keys, so this is trust-on-first-use for the test harness
# only: a real machine's key comes from its own configuration.
ssh-keyscan -t ed25519 -p 2201 127.0.0.1 2>/dev/null | grep -v '^#' | cut -d' ' -f2- >.alchemix/vms/server.hostkey
ssh-keyscan -t ed25519 -p 2202 127.0.0.1 2>/dev/null | grep -v '^#' | cut -d' ' -f2- >.alchemix/vms/laptop.hostkey
echo "VMs up"
