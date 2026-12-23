#!/bin/sh
# Security checks for the delta service, run against a live openBalena. Needs curl and sed.
#
#   TLD=example.com DEVICE_UUID=... DEVICE_API_KEY=... \
#   SRC=registry2.example.com/v2/<a>@sha256:... DEST=registry2.example.com/v2/<b>@sha256:... \
#   FOREIGN=registry2.example.com/v2/<c>@sha256:... ./security-check.sh
#
# SRC and DEST: two release images of the device's own fleet. FOREIGN: a release image of a fleet the
# device does not belong to. CA_BUNDLE: CA file when the instance uses a private CA.
# An expired token (401) cannot be produced here; lib.test.mjs covers it.
set -eu
: "${TLD:?}" "${DEVICE_UUID:?}" "${DEVICE_API_KEY:?}" "${SRC:?}" "${DEST:?}" "${FOREIGN:?}"
REGISTRY=${REGISTRY:-registry2.$TLD}
DELTA=${DELTA:-https://delta.$TLD}
CA_BUNDLE=${CA_BUNDLE:-}
fail=0

repo() { echo "$1" | sed -e 's|^[^/]*/||' -e 's|[:@].*||'; }
# registry token for the device, asking pull on every repository given
token() {
  scopes=
  for r in "$@"; do scopes="$scopes&scope=repository:$r:pull"; done
  curl -sS ${CA_BUNDLE:+--cacert "$CA_BUNDLE"} -u "d_$DEVICE_UUID:$DEVICE_API_KEY" \
    "https://api.$TLD/auth/v1/token?service=$REGISTRY$scopes" | sed -n 's/.*"token" *: *"\([^"]*\)".*/\1/p'
}
# HTTP status of a delta request as the Supervisor: status <token or ''> <src> <dest>
status() {
  curl -sS -o /dev/null -w '%{http_code}' ${CA_BUNDLE:+--cacert "$CA_BUNDLE"} -A 'Supervisor/0.0.0' \
    ${1:+-H "Authorization: Bearer $1"} --get --data-urlencode "src=$2" --data-urlencode "dest=$3" \
    "$DELTA/api/v3/delta"
}
check() { # check <name> <expected> <got>
  if [ "$2" = "$3" ]; then echo "ok    $1 ($3)"; else echo "FAIL  $1: expected $2, got $3"; fail=1; fi
}

check "1. no token gets 401" 401 "$(status '' "$SRC" "$DEST")"

t=$(token "$(repo "$FOREIGN")")
[ -n "$t" ] || { echo "FAIL  could not get a registry token for the device"; exit 1; }
check "2. foreign fleet images get 403" 403 "$(status "$t" "$FOREIGN" "$FOREIGN")"
# a build would answer 504 (building) or 200 (ready) the second time
check "2. no build was started for them" 403 "$(status "$t" "$FOREIGN" "$FOREIGN")"
t=$(token "$(repo "$SRC")" "$(repo "$FOREIGN")")
check "2. own source, foreign destination gets 403" 403 "$(status "$t" "$SRC" "$FOREIGN")"

t=$(token "$(repo "$SRC")")
check "3. token for the source only gets 403" 403 "$(status "$t" "$SRC" "$DEST")"
t=$(token "$(repo "$DEST")")
check "3. token for the destination only gets 403" 403 "$(status "$t" "$SRC" "$DEST")"

# the service must be reachable through haproxy only: its own port must not answer on the public name
direct=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://delta.$TLD:${DELTA_PORT:-8080}/ping" || true)
check "4. port ${DELTA_PORT:-8080} is not published" 000 "$direct"

t=$(token "$(repo "$SRC")" "$(repo "$DEST")")
case $(status "$t" "$SRC" "$DEST") in
  200 | 504) echo "ok    control: a valid request is accepted" ;;
  *) echo "FAIL  control: a valid request for SRC -> DEST was refused, the checks above prove nothing"; fail=1 ;;
esac
exit $fail
