#!/bin/sh
# Runs when the web container starts (installed in /docker-entrypoint.d).
#
# Writes the list of machines nginx believes when they say who a visitor is
# (CF-Connecting-IP) and that they came over https (X-Forwarded-Proto), in the
# two forms nginx.conf includes. TRUSTED_PROXIES narrows it to the machine
# cloudflared runs on; unset, it is every private range, which works wherever
# cloudflared is. Written to /tmp because the root filesystem is read-only.
set -eu

ranges=$(printf '%s' "${TRUSTED_PROXIES:-172.16.0.0/12,10.0.0.0/8,192.168.0.0/16,127.0.0.1}" | tr ',' ' ')

: > /tmp/trusted-proxies.realip
: > /tmp/trusted-proxies.geo
for range in $ranges; do
    case "$range" in
        *[!0-9a-fA-F.:/]*)
            echo "TRUSTED_PROXIES: '$range' is not an IP address or CIDR range" >&2
            exit 1
            ;;
    esac
    echo "set_real_ip_from $range;" >> /tmp/trusted-proxies.realip
    echo "$range 1;" >> /tmp/trusted-proxies.geo
done
