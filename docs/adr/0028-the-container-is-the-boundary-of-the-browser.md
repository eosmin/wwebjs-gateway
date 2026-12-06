# ADR 0028: the container is the boundary of the browser

Status: Accepted (2026-12-04)

## Context

Every session is a Chromium that runs the code of WhatsApp Web, and renders what other people send. The adapter
always starts it with `--no-sandbox` (TDD §6.3): the sandbox of Chromium needs user namespaces or a setuid helper,
which a container platform does not necessarily give. So what keeps a browser away from the host is the container, and
the image has to be built and run with that in mind.

A browser also leaves processes behind when it ends. Their parent becomes process 1 of the container, and Node only
collects the processes it started itself. The check for a browser left by a dead gateway (`docs/sessions.md`) closes
it only when its parent is process 1 and the gateway is not process 1.

## Decision

- Debian, with the Chromium of Debian (`PUPPETEER_SKIP_DOWNLOAD=true`, `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`),
  `fonts-liberation` and `ffmpeg`. Chromium is not pinned to a version: a build that installs it takes the one of the
  Debian archive. A cached layer keeps the old one, so CI passes a key as `APT_CACHE_BUST`: first the ISO week, since the
  apt cache key PR the day and a digest of what the Debian archive lists (`scripts/apt-cache-key.sh`), so a fix
  reaches the build when Debian publishes it; whoever builds elsewhere passes the week (`docs/deploy-vps.md`).
- The gateway runs as the non-root user `node`. The image has no setuid or setgid program, no Chromium sandbox
  package, and no npm, corepack or yarn.
- `tini` is process 1. It collects what the browsers leave behind and passes `SIGTERM` to its child only: the
  gateway closes its browsers itself. A stop during the migration waits for the migration to end, because one cut
  short blocks every later start.
- The image works with a read-only root, a tmpfs on `/tmp`, the volume of `/data`, every capability dropped and
  `no-new-privileges`. CI runs it that way and starts a browser with the options of the adapter.
- Base images are pinned by the digest of their multi-platform index, in `Dockerfile`, `docker-compose.yml` and the
  service containers of CI. To move one, read the digest with `docker buildx imagetools inspect <image:tag>` and
  change every copy; `tests/ops/image-pins.spec.ts` fails while they differ.

## Consequences

- A page that takes over a renderer runs as `node` inside the container. It can read what the gateway can: the saved
  logins of **every** session under `/data`, and the secrets of the environment. The container protects the host, not
  the data of the gateway.
- Whoever runs the image has to keep the boundary: no `--privileged`, no added capabilities, no Docker socket or host
  folder mounted, and outgoing traffic restricted where the platform can do it. The SSRF guard covers the requests
  the gateway makes for webhooks and media, not those of the browser. Both compose files set the least privileges
  (steps 11.3 and 11.4). Compose cannot filter traffic by destination, so restricting what leaves the container is
  left to the firewall of the server (`docs/deploy-vps.md`; [ADR 0037](0037-filter-the-outgoing-traffic-on-the-server.md)).
- A rebuild of the same commit can hold a newer Chromium or newer Debian packages. The pin by digest fixes where the
  build starts, not everything it installs; the scan of the built image judges the result.
- Dependabot does not read the service containers of a workflow, so moving a compose image needs the copy in
  `ci.yml` changed by hand.
- The image is much larger than before the browser.

## Alternatives considered

- The sandbox of Chromium, with a seccomp profile or user namespaces: depends on settings of the host that a managed
  platform does not offer.
- The browser that puppeteer downloads: it gets no Debian security updates and does not exist for every architecture
  the image can be built for.
- `docker run --init`, or `init: true` in compose, instead of `tini` in the image: holds only where whoever runs the
  image remembers it.
- Pinning the version of every Debian package: the archive removes old versions, so the build would stop working as
  soon as a fix is published.
