#!/bin/sh
set -eu

# DSH requires a concrete bind address; Docker publishes this port on host loopback only.
bind_host="${DYBO_BIND_HOST:-$(hostname -i | cut -d ' ' -f 1)}"
port="${DYBO_PORT:-8080}"
if [ "${1:-}" = "--healthcheck" ]; then
  exec curl --noproxy '*' -fsS "http://${bind_host}:${port}/console" >/dev/null
fi
exec dsh --profile web --patch "$DSH_PATCH" --host "$bind_host" --port "$port" --no-open
