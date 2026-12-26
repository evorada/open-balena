# Delta updates

With delta updates a device downloads only the difference between the release it runs and the
release it moves to, not whole image layers. In our test a release that changed one small file in a
42 MB layer was a 10 KB download as a delta and a 42 MB download without.

Deltas are off by default. You turn them on per fleet.

## How it works

1. The Supervisor on the device asks `https://delta.<your domain>` for a delta between its current
   image and the new one. It sends the registry token it would use to pull the images.
2. The `delta` service checks that the token may pull both images. If the delta is not in the
   registry yet, the service starts building it and answers "not ready"; the device asks again.
3. The service pulls both images, creates the delta with balena-engine and pushes it to the registry
   next to the new image.
4. The device pulls the delta and applies it.

If the service is stopped or refuses the request, the device does a regular pull.

## What the server needs

- The `delta` service from `docker-compose.yml`. It starts with the rest of the stack and needs no
  settings of its own.
- A privileged container: balena-engine runs inside it.
- Disk on the volume `delta-engine-data` for one build at a time: the source image, the destination
  image and the delta, uncompressed. Everything is removed after each build. A build does not start
  with less than `MIN_FREE_GB` (default 2) free; the device then does a regular pull.
- Registry storage for the deltas. Each delta is a tag `delta-<hash>` in the repository of the new image.

The settings of the service are listed in [`src/delta/README.md`](../src/delta/README.md).

## Enable deltas on a fleet

```bash
balena env set BALENA_SUPERVISOR_DELTA 1 --fleet <fleet>
balena env set BALENA_SUPERVISOR_DELTA_VERSION 3 --fleet <fleet>
```

Both are needed. Without the second one the Supervisor asks for version 2 deltas, which this service
does not make, and does a regular pull.

The commands print nothing. `balena env list --fleet <fleet> --config` shows both variables (without
`--config` they are not listed).

Then deploy a release as usual. Devices move from their current release to the new one by delta.

## Check that a delta was used

On the device, or in a host OS terminal:

```bash
journalctl --no-pager -u balena-supervisor | grep -i delta
```

A delta update shows lines that contain:

```
Applying balena delta: registry2.<your domain>/v2/…:delta-…
Delta applied successfully
```

Each line starts with the image names. Lines with `Delta image download`, `Starting delta to` and
`Using registry auth token` around them are normal. `Delta still processing remotely` before these
lines means the device waited for the build. `Falling back to regular pull due to delta server
error` means no delta was used.

On the server, `docker compose logs delta` shows one JSON line per request:

```
{"time":"…","event":"request","status":504,"result":"building",…,"client":"supervisor",…}
{"time":"…","event":"build","result":"ok",…,"delta":"registry2.<your domain>/v2/…:delta-…","seconds":2.3,"bytes":1049}
{"time":"…","event":"request","status":200,"result":"ready",…,"client":"supervisor",…}
```

504 `building` followed by 200 `ready` is the normal course of a first request: 504 is how the
service tells the device to ask again. The engine's own warnings between these lines (`failed to
mount layer`, `reference for unknown type`) are harmless.

## Disable

```bash
balena env list --fleet <fleet> --config
balena env rm <id of BALENA_SUPERVISOR_DELTA> --config
```

The first command shows the id; the second asks you to confirm (add `--yes` in a script). Devices go
back to regular pulls. `BALENA_SUPERVISOR_DELTA_VERSION` can stay: it does nothing without the first
variable. To
switch deltas off for every fleet at once, stop the service: `docker compose stop delta`.

## Known limits

- The first device that asks for a delta waits while it is built. Small images take seconds; plan a
  few minutes for images of several GB. Devices that ask later get the stored delta at once.
- One delta is built at a time. Others wait in a queue.
- A build that fails is not tried again for one hour (`FAILURE_TTL_SECONDS`). Devices do a regular
  pull in the meantime.
- A delta is made for one pair of releases. A device that skips releases needs its own delta.
- A base image under a moving tag (`alpine:3`, `node:22`) can change between two builds of your
  release. The delta then contains the whole new base image. Pin base images by digest:
  `FROM alpine:3.20@sha256:…`.
- A delta older than `DELTA_MAX_AGE_DAYS` is deleted and built again if a device still needs it: see
  [Old deltas](#old-deltas).
- Tested with one device type (generic-amd64) and single-container releases.

## Old deltas

Once a day (and one minute after it starts) the `delta` service deletes deltas from the registry
that are older than `DELTA_MAX_AGE_DAYS` (default 30) and that no device was given since the last
run. Set it to `0` to keep every delta. A deleted delta that a device asks for again is built again;
that device waits for one build.

The service deletes only images tagged `delta-<hash>` that carry the engine's delta label. Release
images are never touched. To delete, it signs its own registry token with the API's token key on
the `certs-data` volume, because the builder token it normally uses may not delete. Without that key
(`TOKEN_AUTH_KEY_FILE`, `TOKEN_AUTH_KID_FILE`) the cleanup is off and the log says so.

Deleting a delta removes its tag and manifest. The registry frees the storage only when its garbage
collection runs, which nothing in the stack does by itself:

```bash
docker compose stop delta
docker compose exec registry docker-registry garbage-collect /etc/docker-registry.yml
docker compose start delta
```

Run it when no release is being pushed, and with the `delta` service stopped as above: an upload in
progress can lose layers, and a delta pushed at that moment would stay in the registry broken. Devices
do regular pulls while the service is stopped. Add `--dry-run` to see what it would remove. It also removes layers of image repositories the API has deleted.

## Check the access rules

[`src/delta/scripts/security-check.sh`](../src/delta/scripts/security-check.sh) asks the service for
deltas a device must not get and reports what it answers. Its header says how to run it.

## Keeping the fork up to date

Delta support lives in a fork of [balena-io/open-balena](https://github.com/balena-io/open-balena).
These are all the files it adds or changes:

| File | Change |
| --- | --- |
| `src/delta/` | new: the delta service |
| `.github/workflows/delta-image.yml` | new: tests and image build |
| `docs/delta-updates.md` | new: this page |
| `docker-compose.yml` | added: service `delta`, volume `delta-engine-data` |
| `src/haproxy/haproxy.cfg` | added: host `delta.` in both frontends, `delta-backend` |
| `src/balena-tests/balena.sh` | added: `check_delta_update` and its call; `deploy_release` takes an argument |
| `.github/renovate.json` | added: one manager and one rule for balena-engine |
| `.github/workflows/flowzone.yml` | added: one `if:` line, Flowzone runs only in the upstream repository |
| `README.md` | changed: two lines in "Differences between openBalena and balenaCloud" |

To take a new upstream release:

```bash
git remote add upstream https://github.com/balena-io/open-balena.git   # once
git fetch upstream --tags
git checkout master
git merge upstream/master
node --test src/delta/lib.test.mjs
```

Conflicts can only come from the last six files in the table; each change there is a small added
block. After the merge, start the stack and run the delta check in `src/balena-tests/balena.sh`
(or deploy two releases to a test fleet and look for `Delta applied successfully`).

Two versions need a look when they move:

- `BALENA_ENGINE_VERSION` in `src/delta/Dockerfile`. The service calls the engine's `/images/delta`
  route. Newer engine branches name it differently, so a new engine version needs the delta check
  before it is merged. Renovate opens the pull request but does not merge it.
- The Supervisor on the devices. The answers it expects from the delta service are listed in
  `src/delta/README.md`; they come from `src/lib/docker-utils.ts` in balena-supervisor.
