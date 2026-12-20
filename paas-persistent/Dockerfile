# Generic Linux container PaaS build (any platform that runs an amd64 container with >= 512MB RAM).
# Build context: this paas-persistent/ directory, AFTER placing the three binaries:
#   rootfs/usr/local/bin/core     = Mihomo linux-amd64 (v1.19.33 verified; needs the gVisor build for userspace OpenVPN)
#   rootfs/usr/local/bin/edge     = Caddy linux-amd64
#   rootfs/usr/local/bin/refresh  = built from ./refresh (cd refresh && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o ../rootfs/usr/local/bin/refresh .)
# and after generating rootfs/etc/app/seeds/<cc>.yaml + rootfs/etc/app/feed/list.txt.
# The binaries are NOT committed to this repository; download official releases yourself.
FROM alpine:3.20
RUN apk add --no-cache ca-certificates
COPY rootfs/ /
RUN chmod +x /usr/local/bin/start.sh /usr/local/bin/core /usr/local/bin/edge /usr/local/bin/refresh
EXPOSE 8080
CMD ["/bin/sh", "/usr/local/bin/start.sh"]
