#!/bin/sh
# Resolve the configuration, start balena-engine (no containers are run: no bridge, no iptables),
# then the delta server.
set -eu

# ---- configuration ----
# Kubernetes (Helm) passes BALENA_TLD, REGISTRY_HOST, TOKEN_AUTH_BUILDER_TOKEN and TOKEN_AUTH_PUB_FILE.
# openBalena compose passes only DNS_TLD (.env): the rest comes from what the stack already shares,
# /balena/<tld>.env (volume resin-data) and /certs (volume certs-data).
# As in the other openBalena services, BALENA_TLD is another name for DNS_TLD, and openBalena on
# balenaOS prefixes its names with the device UUID (see src/balena-tests/balena.sh).
DNS_TLD=${DNS_TLD:-${BALENA_TLD:?set DNS_TLD (openBalena compose) or BALENA_TLD}}
BALENA_TLD=${BALENA_DEVICE_UUID:+$BALENA_DEVICE_UUID.}$DNS_TLD
TLD=$BALENA_TLD
CONF=${CONF:-/balena/$TLD.env}
CA=${CA_BUNDLE:-/certs/ca-bundle.pem}
TOKEN_AUTH_PUB_FILE=${TOKEN_AUTH_PUB_FILE:-/certs/private/api.$TLD.pem}

# The env file and the certificates are written by other services some time after the stack starts.
conf_var() { sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -n 1; }
missing() {
  [ -n "${TOKEN_AUTH_BUILDER_TOKEN:-}" ] || [ -n "$(conf_var TOKEN_AUTH_BUILDER_TOKEN)" ] ||
    { echo "builder token (TOKEN_AUTH_BUILDER_TOKEN, or that key in $CONF)"; return; }
  [ -s "$TOKEN_AUTH_PUB_FILE" ] || { echo "API token-auth certificate $TOKEN_AUTH_PUB_FILE"; return; }
  # compose (token not passed in): cert-manager links the CA bundle just after the API certificate
  [ -n "${TOKEN_AUTH_BUILDER_TOKEN:-}" ] || [ -s "$CA" ] || { echo "CA bundle $CA"; return; }
}
waited=0
while what=$(missing) && [ -n "$what" ]; do
  if [ "$waited" -ge "${CONFIG_WAIT_SECONDS:-300}" ]; then
    echo "delta: giving up after ${waited}s, still missing: $what" >&2
    exit 1
  fi
  [ $((waited % 30)) -ne 0 ] || echo "delta: waiting for $what"
  sleep 5
  waited=$((waited + 5))
done
TOKEN_AUTH_BUILDER_TOKEN=${TOKEN_AUTH_BUILDER_TOKEN:-$(conf_var TOKEN_AUTH_BUILDER_TOKEN)}
REGISTRY_HOST=${REGISTRY_HOST:-$(conf_var REGISTRY2_HOST)}
REGISTRY_HOST=${REGISTRY_HOST:-registry2.$TLD}
export BALENA_TLD REGISTRY_HOST TOKEN_AUTH_BUILDER_TOKEN TOKEN_AUTH_PUB_FILE

# trust the private openBalena CA: registry (certs.d) and token realm api.<tld> (system store)
if [ -s "$CA" ]; then
  mkdir -p "/etc/balena-engine/certs.d/$REGISTRY_HOST" /usr/local/share/ca-certificates
  cp "$CA" "/etc/balena-engine/certs.d/$REGISTRY_HOST/ca.crt"
  cp "$CA" /usr/local/share/ca-certificates/openbalena.crt
  update-ca-certificates >/dev/null 2>&1 || true
  export NODE_EXTRA_CA_CERTS="$CA" # the server calls the registry itself to delete old deltas
fi

# a container stopped and started again keeps /var/run: the old pid file would block the engine
rm -f /var/run/balena-engine.pid
balena-engine-daemon \
  --host "unix://${ENGINE_SOCKET:-/var/run/balena-engine.sock}" \
  --data-root /var/lib/balena-engine \
  --storage-driver "${STORAGE_DRIVER:-overlay2}" \
  --bridge none --iptables=false --ip-masq=false \
  ${ENGINE_ARGS:-} &
engine=$!
trap 'kill $engine 2>/dev/null' EXIT INT TERM

i=0
until balena-engine --host "unix://${ENGINE_SOCKET:-/var/run/balena-engine.sock}" version >/dev/null 2>&1; do
  i=$((i + 1))
  [ $i -lt 60 ] || { echo "balena-engine did not start" >&2; exit 1; }
  kill -0 $engine 2>/dev/null || { echo "balena-engine exited" >&2; exit 1; }
  sleep 1
done

# leftovers of a build that was killed (restart, OOM): this engine holds nothing worth keeping
balena-engine --host "unix://${ENGINE_SOCKET:-/var/run/balena-engine.sock}" system prune --all --force >/dev/null 2>&1 ||
  echo "delta: prune at startup failed" >&2

node /app/server.mjs &
server=$!
trap 'kill $server $engine 2>/dev/null' EXIT INT TERM
# exit (-> pod restart) when either of them ends
while kill -0 $engine 2>/dev/null && kill -0 $server 2>/dev/null; do sleep 5; done
exit 1
