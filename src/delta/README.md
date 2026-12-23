# open-balena-delta

Delta server for openBalena: answers `GET /api/v3/delta` at `delta.<domain>` and
builds balena-engine (v3) delta images, so devices download only the difference
between two releases.

## Origin

Imported from [efriends-at/open-balena-helm](https://github.com/efriends-at/open-balena-helm),
directory `images/delta/`, at commit
[`151adfcdcfee804b92b96c7ecc923a86d312e8fd`](https://github.com/efriends-at/open-balena-helm/tree/151adfcdcfee804b92b96c7ecc923a86d312e8fd/images/delta)
(18 Dec 2026). Licence: AGPL-3.0, the same as openBalena (see `LICENSE` in the
repository root).

Imported files: `Dockerfile`, `entrypoint.sh`, `lib.mjs`, `server.mjs`, `lib.test.mjs`.

## Configuration

In openBalena's docker compose the service needs no settings of its own. It takes `DNS_TLD` from
`.env` and reads the rest from the volumes the stack already shares:

| Setting | Default | Source in compose |
| --- | --- | --- |
| `DNS_TLD` | required; `BALENA_TLD` is accepted as another name for it | `.env` |
| `BALENA_DEVICE_UUID` | unset; when set (openBalena on balenaOS) it is put in front of the domain | |
| `CONF` | `/balena/<tld>.env` | volume `resin-data:/balena` |
| `TOKEN_AUTH_BUILDER_TOKEN` | key of the same name in `CONF` | |
| `REGISTRY_HOST` | `REGISTRY2_HOST` in `CONF`, else `registry2.<tld>` | |
| `TOKEN_AUTH_PUB_FILE` | `/certs/private/api.<tld>.pem` | volume `certs-data:/certs` |
| `CA_BUNDLE` | `/certs/ca-bundle.pem` | volume `certs-data:/certs` |
| `CONFIG_WAIT_SECONDS` | `300` | |
| `PORT` | `8080` | |
| `MIN_FREE_GB` | `2` | free space a build needs in `/var/lib/balena-engine` (give it a volume) |
| `MAX_QUEUE` | `50` | builds waiting behind the running one |
| `MAX_BUILDS_PER_HOUR` | `60` | new builds one device may start |
| `DELTA_MAX_AGE_DAYS` | `30` | older deltas are deleted from the registry; `0` keeps them all |
| `TOKEN_AUTH_KEY_FILE` | `/certs/private/api.<tld>.key` | the API's token key, to sign the token that deletes; cleanup is off without it |
| `TOKEN_AUTH_KID_FILE` | `/certs/private/api.<tld>.kid` | its key id |

Other services write the env file and the certificates some time after the stack starts. The
entrypoint waits up to `CONFIG_WAIT_SECONDS` for the builder token, the API certificate and (when the
token comes from the env file) the CA bundle, then
exits with a message naming what is missing.

Disk use: every build removes the images it pulled and the delta it made, then prunes unattached
layers. The entrypoint prunes everything at startup. A build that would start with less than
`MIN_FREE_GB` free in `/var/lib/balena-engine` fails at once, so devices get 400 and do a regular pull (the
failure is remembered for `FAILURE_TTL_SECONDS`).

Limits: with `MAX_QUEUE` builds waiting, or after one device (the token's `sub`) has started
`MAX_BUILDS_PER_HOUR` builds in the last hour, a request for a delta that is not built yet gets 400 and
the device does a regular pull. Deltas that exist or are being built are still answered.

Cleanup: once a day, and one minute after start, deltas older than `DELTA_MAX_AGE_DAYS` that no device
was given since the last run are deleted from the registry (tag `delta-<hash>` and the engine's delta
label, nothing else). The registry frees the storage when its garbage collection runs; see
`docs/delta-updates.md`.

Monitoring: `GET /metrics` on port 8080 gives Prometheus metrics (builds, failures, build seconds,
queue length, free disk, requests by status). It answers on the internal network only: a request that
came through haproxy gets 404. `alerts.yml` has starting alert rules; `promtool test rules
alerts.test.yml` checks them. Every request and every build also logs one JSON line (`"event":
"request"` or `"build"`) with source, destination, result and duration.

The server listens on plain HTTP on `PORT` (8080). `GET /ping` answers 200 while balena-engine
responds, and 503 otherwise. Kubernetes deployments set `BALENA_TLD`, `REGISTRY_HOST`,
`TOKEN_AUTH_BUILDER_TOKEN` and `TOKEN_AUTH_PUB_FILE` directly.

## Response contract

`GET /api/v3/delta?src=<image>&dest=<image>` with `Authorization: Bearer <device registry token>`.
The Supervisor falls back to a regular pull only on a 4xx answer other than 401. It retries the
delta forever on any other 5xx, so this server answers 5xx only as the 504 below.

| Situation | Answer to the Supervisor | Supervisor then |
| --- | --- | --- |
| Delta is ready | 200 `{"name": "<delta image>"}` | Pulls the delta |
| Build is queued or running | 504 | Asks again later |
| Token missing or expired | 401 | Asks again; no regular pull |
| Token cannot pull src or dest, bad signature, wrong audience, not yet valid | 403 | Regular pull |
| Build failed within `FAILURE_TTL_SECONDS` (3600) | 400 | Regular pull |
| Build ran past `BUILD_TIMEOUT_SECONDS` (1800) | 400 until the failure TTL expires | Regular pull |
| Image not in this registry, or a v2 (rsync) request | 400 | Regular pull |
| Any unexpected server error | 400 | Regular pull |

Clients whose User-Agent does not start with `Supervisor/` (the host OS updater) always get 200;
`{"name": ""}` means there is no delta. `lib.test.mjs` has one `contract:` test per row.

## Local changes

Newest first. List every change to the imported files here.

- `lib.mjs`, `server.mjs`, `entrypoint.sh`: daily cleanup of deltas older than `DELTA_MAX_AGE_DAYS`,
  with a registry token the service signs itself (T4.1).
- `lib.mjs`, `server.mjs`: a missing or expired token answers 401, not 403; the token's audience
  must be the registry; the request decision (`decide`), the build queue (`createJobs`) and the
  error wrapper (`respond`) moved into `lib.mjs` so tests cover them; a build that ignores its
  abort signal still ends at the timeout (T1.3).
- `entrypoint.sh`: resolve the configuration from `DNS_TLD`, `/balena/<tld>.env` and `/certs`,
  wait for the builder token and the API certificate, and stop with a clear message when they
  never appear (T1.2).
- `server.mjs`: read the API certificate at startup and exit with a clear message when it is
  missing or unreadable; a missing required variable prints one line, not a stack trace (T1.2).

## Build and test

```bash
node --test src/delta/lib.test.mjs
docker build src/delta
```
