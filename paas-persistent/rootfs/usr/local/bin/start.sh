#!/bin/sh
# Starts the three neutral-named components:
#   core    = Mihomo (userspace OpenVPN outbound, VLESS+WS listeners)
#   edge    = Caddy (path router + subscription feed + cover page)
#   refresh = periodic VPNGate pool refresher with hot-reload
mkdir -p /tmp/lists /etc/app/feed
for f in /etc/app/seeds/*.yaml; do
  b=$(basename "$f")
  [ -f "/tmp/lists/$b" ] || cp "$f" "/tmp/lists/$b"
done
/usr/local/bin/core -d /tmp -f /etc/app/core.yaml &
/usr/local/bin/refresh &
exec /usr/local/bin/edge run --config /etc/app/edge.conf --adapter caddyfile
