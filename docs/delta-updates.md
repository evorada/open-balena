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

Then deploy a release as usual. Devices move from their current release to the new one by delta.

## Check that a delta was used

On the device, or in a host OS terminal:

```bash
journalctl -u balena-supervisor | grep -i delta
```

A delta update shows:

```
Applying balena delta: registry2.<your domain>/v2/…:delta-…
Delta applied successfully
```

`Delta still processing remotely` before these lines means the device waited for the build.
`Falling back to regular pull due to delta server error` means no delta was used.

On the server, `docker compose logs delta` shows one line per request with the answer and the reason.

## Disable

```bash
balena env rm <id of BALENA_SUPERVISOR_DELTA> --config
```

Find the id with `balena env list --fleet <fleet> --config`. Devices go back to regular pulls. To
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
- Deltas are never deleted from the registry. They share most storage with the images, so each one
  costs about its download size.
- For a few seconds after the service stops, devices get an error and retry before they fall back
  to a regular pull.
- Tested with one device type (generic-amd64) and single-container releases.

## Check the access rules

[`src/delta/scripts/security-check.sh`](../src/delta/scripts/security-check.sh) asks the service for
deltas a device must not get and reports what it answers. Its header says how to run it.
