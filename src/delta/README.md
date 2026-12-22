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

Files imported unchanged: `Dockerfile`, `entrypoint.sh`, `lib.mjs`, `server.mjs`,
`lib.test.mjs`.

## Local changes

None yet. List every change to the imported files here, newest first.

## Build and test

```bash
node --test src/delta/lib.test.mjs
docker build src/delta
```
