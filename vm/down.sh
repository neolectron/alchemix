#!/usr/bin/env bash
# Stops the test VMs and waits until QEMU has released their ports.
pattern='qemu-system.*-name (server|laptop)'
pkill -f "$pattern" 2>/dev/null || true
for _ in $(seq 60); do
  pgrep -f "$pattern" >/dev/null || exit 0
  sleep 0.5
done
pkill -9 -f "$pattern" 2>/dev/null || true
sleep 1
