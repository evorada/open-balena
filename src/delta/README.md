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

Other services write the env file and the certificates some time after the stack starts. The
entrypoint waits up to `CONFIG_WAIT_SECONDS` for the builder token, the API certificate and (when the
token comes from the env file) the CA bundle, then
exits with a message naming what is missing.

The server listens on plain HTTP on `PORT` (8080). `GET /ping` answers 200 while balena-engine
responds, and 503 otherwise. Kubernetes deployments set `BALENA_TLD`, `REGISTRY_HOST`,
`TOKEN_AUTH_BUILDER_TOKEN` and `TOKEN_AUTH_PUB_FILE` directly.

## Local changes

Newest first. List every change to the imported files here.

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
