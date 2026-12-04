# Deploying on a VPS

What the gateway needs from a server, and what the repository provides for it today: the image and
`docker-compose.prod.yml`. **The reverse proxy configuration, the backup script and a verification on a
real server are not available yet: they come with step 11 of the plan** (see "Not available yet" below).
This guide does not describe files, scripts or commands that do not exist, and
it does not choose a host: the hosting is an open decision of the owner (`docs/TDD.md` §11). For the same
requirements on a managed platform, read [deploy-railway](deploy-railway.md); for what to keep and how to
restore it, read [backup-restore](backup-restore.md).

## What the gateway needs

| Need           | Detail                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| One process    | **Exactly one replica**: a session's browser and saved login belong to one Node process ([limits](limits.md)) |
| PostgreSQL     | `DATABASE_URL`. The development stack uses PostgreSQL 18 (`docker-compose.yml`). The migrations are applied by the entrypoint before the gateway starts |
| Redis          | `REDIS_URL`, with **persistence on (AOF)** and **no eviction** (`--appendonly yes --maxmemory-policy noeviction` in `docker-compose.yml`): BullMQ keeps the send queue, the delivery queue and the retention jobs there, and an eviction policy would delete jobs without a word |
| A disk that survives | `WWEBJS_DATA_PATH` holds the saved login of every session, which is an account credential; `WWEB_CACHE_PATH` holds the saved WhatsApp Web pages. In the image both are under `/data` (`/data/wwebjs_auth`, `/data/wwebjs_cache`) and have to be a **persistent volume** |
| A browser      | Each started session is its own Chromium, and the gateway needs `PUPPETEER_EXECUTABLE_PATH` to find it. Memory grows with the sessions you start: measure with your own sessions before you size the host (the TDD estimates 200 to 500 MB per session) |
| TLS and WebSocket | Put a reverse proxy in front: TLS ends there, and it has to pass WebSocket upgrades for `/socket.io` ([websocket](websocket.md)) |
| Outbound access | To WhatsApp Web, and to the hosts of your webhooks and media URLs |

## The image

The `Dockerfile` builds a Debian (`bookworm-slim`) image with Node 24.20.0, Chromium, `ffmpeg` and the
Liberation fonts. It runs as the non-root user `node`, listens on port 3000 and sets
`NODE_ENV=production` and `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`. Its `HEALTHCHECK` calls
`GET /health` on `PORT`. `/data` is declared as a volume: mount your own there, or Docker creates an
anonymous one that a new container does not take over.

Process 1 is `tini`. `docker-entrypoint.sh` requires `DATABASE_URL`, runs `prisma migrate deploy`, and
then starts the gateway with `exec`, so `SIGTERM` reaches the gateway and starts its graceful shutdown. A
stop during a migration waits for the migration to end and starts nothing. Give the container a grace
period above 30 seconds (`docker stop --timeout 40`, `stop_grace_period` in compose).

The browser runs without its own sandbox, so the container is the boundary
([ADR 0028](adr/0028-the-container-is-the-boundary-of-the-browser.md)). Run it with the least it needs;
CI runs the image this way:

```bash
docker run --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -v gateway-data:/data …
```

The Debian packages, Chromium among them, are installed while the image is built, and Docker reuses
those layers from its cache. Pass the week as a build argument, as CI does, so a build gets the fixes
published since the last one:

```bash
docker build --build-arg APT_CACHE_BUST="$(date -u +%G-W%V)" .
```

Never add `--privileged`, capabilities, the Docker socket or a folder of the host, and restrict the
outgoing traffic where you can.

## The production stack

`docker-compose.prod.yml` runs the gateway, PostgreSQL and Redis on one server. It needs Docker Engine 28
or later (older engines let other machines of the local network reach a port published on the loopback)
with the Compose plugin.

1. In the root of the repository, create `.env.production.local` readable by its owner only
   (`install -m 600 deploy/prod.env.example .env.production.local`) and fill the required values. Git and
   Docker ignore the file. A variable of the same name exported in your shell wins over it.
2. Build and start. Every command on this file needs both `--env-file` and `APT_CACHE_BUST`:

   ```bash
   export APT_CACHE_BUST="$(date -u +%G-W%V)"
   docker compose --env-file .env.production.local -f docker-compose.prod.yml up -d --build --wait
   ```

3. Point a reverse proxy **of the same server** at `127.0.0.1:3000` (`API_PORT` moves it) and set
   `TRUST_PROXY_HOPS=1`.

What the file does:

| Piece | What it does |
| ----- | ------------ |
| `api` | Read-only root, tmpfs on `/tmp`, no capabilities, `no-new-privileges`, 1 GB of `/dev/shm`, the volume `gateway-data` on `/data`, 40 s to stop |
| Ports | Only the gateway publishes one, on `127.0.0.1`. PostgreSQL and Redis publish none |
| Networks | `backend` has no route out and holds PostgreSQL and Redis; the gateway is also on `edge`, its way out |
| Redis | A password (`REDIS_PASSWORD`), AOF, `--maxmemory ${REDIS_MAXMEMORY}` and `noeviction`. **Never an `allkeys-*` or `volatile-*` policy** ([webhooks](webhooks.md#redis-for-the-queues)) |
| Healthcheck | Healthy means `/ready` answers `200` **and** the disk of `/data` has `DATA_MIN_FREE_MB` free (1024 MB by default) |
| Fixed settings | `NODE_ENV=production`, `ENABLE_DOCS=false`, host, port, the connection strings and the paths of the data win over the env file |
| Restart and logs | `unless-stopped`; the logs rotate at 10 MB, five files |

- **Unhealthy is a state, not an action:** Docker does not restart the container for it, and nothing
  notifies you. Watch `docker compose … ps`, or `/ready` and the disk from your own monitoring.
- **Sizing `REDIS_MAXMEMORY`:** well above `SEND_QUEUE_MAX_BYTES_TOTAL` (256 MiB by default), with room
  for the deliveries, which have no byte budget. Leave the host memory for the browsers, PostgreSQL and
  the copy Redis makes while it rewrites its AOF.
- **`POSTGRES_PASSWORD`** is applied when the database is created. Changing the file later does not change
  the database: run `ALTER ROLE gateway PASSWORD …` too.
- **Outgoing traffic is not restricted:** Compose cannot filter by destination, and the browser can reach
  whatever the container can, including the metadata address of a cloud server (`169.254.169.254`) and
  private networks around the server, and the services of the server itself. Close them in the firewall:
  traffic that is forwarded (the metadata address, other machines) in the `DOCKER-USER` chain of iptables
  or at the provider, and traffic to the server itself, which `DOCKER-USER` never sees, in `INPUT` (deny
  what arrives from the Docker bridges).
- **Never** run `docker compose … down --volumes` on this file: it deletes the saved logins, the database
  and the queues.

`scripts/smoke-compose.sh <image>` brings both compose files up with a built image, in projects of its own
that it removes afterwards; CI runs it on every pull request.

## Configuration

The gateway starts in **production mode whenever `NODE_ENV` is unset or empty**, and in that mode it
refuses to start ([ADR 0007](adr/0007-production-is-the-default-and-fails-fast.md)):

- with the public placeholders of `.env.example` as `ADMIN_API_KEY` or `METRICS_TOKEN`;
- with `ENABLE_DOCS=true`, or `CORS_ORIGINS` containing `*`;
- with a `WEBHOOK_PRIVATE_HOST_ALLOWLIST` or `MEDIA_PRIVATE_HOST_ALLOWLIST` range wider than `/8` (IPv4)
  or `/7` (IPv6).

The variables with no default are `PUBLIC_BASE_URL`, `DATABASE_URL`, `REDIS_URL` and `ADMIN_API_KEY` (32
characters or more). Set `METRICS_TOKEN` (32 or more) if a scraper will read `/metrics`: without it only an
admin key can. All of them are in [config-reference](config-reference.md).

Behind a reverse proxy, `TRUST_PROXY_HOPS` is the number of proxies in front of the gateway, so the
client address (the allowlist of a key and the rate limit) is read from `X-Forwarded-For`. With a value
above `0` the address is whatever the header says, so **only the proxy may be able to reach the port of
the gateway**: publish it to the proxy's network or restrict it with a firewall, never to the internet
([authentication](authentication.md)).

## Probes, shutdown and restarts

- `GET /health` is liveness: `200` while the process runs, also during shutdown, and it does not look at
  Postgres or Redis. `GET /ready` is readiness: `503` when Postgres, Redis or the folder of the saved
  logins fail, or while the gateway shuts down ([system](system.md)).
- On `SIGTERM` the gateway refuses new requests (`503 SHUTTING_DOWN`), shuts down in order and ends within **30 seconds** at most (a fixed limit of the code, not a variable);
  the supervisor's grace period has to be **longer than that**, or the container is killed in the middle
  of the shutdown ([sessions](sessions.md), [send-queue](send-queue.md)). A restart restores the sessions
  one after another (`SESSION_START_STAGGER_MS`), without a QR code when the volume is intact.
- Restart policy: let the supervisor restart the process when it exits. An invalid environment, or a
  Postgres or Redis that cannot be reached at start, ends the process with a message on stderr and exit code
  1.
- After the start: watch `/ready` and `gw_sessions{status="ready"}`, and load `ops/prometheus-alerts.yml`
  into Prometheus ([metrics](metrics.md), [operations](operations.md)).

## Updating

Build the new image, stop the gateway (the sessions keep their login; the shutdown does not log them
out), start it, and the entrypoint migrates the database. Before a change that carries a migration,
take a backup ([backup-restore](backup-restore.md)). The rollback of a migration is the script of the same
name in `prisma/rollbacks/`; the rollback of the gateway is the previous commit, built again
([upgrading](upgrading.md)).

## Not available yet

These are the pieces the plan assigns to step 11, and the reason this guide stays at requirements:

| Missing                                              | Step   |
| ---------------------------------------------------- | ------ |
| The `deploy/` files (reverse proxy configuration, backup script) and this guide verified end to end on a real server | 11.5 |
| Publishing the image from CI and tagging it            | 11.6   |
| The choice of host                                     | The owner, `docs/TDD.md` §11 |

Never put the gateway in front of real conversations from the development compose: it has public default
credentials.
