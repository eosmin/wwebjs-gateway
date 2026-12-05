# Deploying on a VPS

What the gateway needs from a server, and what the repository provides for it: the image,
`docker-compose.prod.yml` and the files of `deploy/` (the reverse proxy, a wrapper of Compose, the backup
and the restore). CI builds the image, starts the stack and runs a backup and a restore against it.
**Nothing here has been verified on a real server yet** (see "Not available yet" below). It does not
choose a host: the hosting is an open decision of the owner (`docs/TDD.md` §11). For the same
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
| Outbound access | **Direct**, to WhatsApp Web and to the hosts of your webhooks and media URLs: deliveries and media downloads never use a proxy of the environment ([webhooks](webhooks.md)) |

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

### The published image

Each push to `main` that passes the four required checks is published by the `publish` job of CI as
`ghcr.io/eosmin/wwebjs-gateway:sha-<commit>`, one tag for each commit and none that moves
([ADR 0041](adr/0041-publish-the-image-to-a-private-package.md)). The package is private: pulling it
needs `docker login ghcr.io` with a personal access token (classic) with only `read:packages`. The
compose file of this guide still builds on the server.

The package has to stay private, and GitHub lets nobody make a public package private again. The job
asks for its visibility right before the push and fails if it is not `private` or cannot be read. If the
package is ever deleted, do not let a workflow create it again: a workflow gives a new package the
visibility of the repository, which is public. Create it first by hand:

1. With a personal access token (classic) with `write:packages`, push any empty image, without the
   `org.opencontainers.image.source` label, to `ghcr.io/<owner>/wwebjs-gateway`.
2. See in the page of the package that it says **Private**.
3. In its settings, under **Manage Actions access**, add the repository with the **Write** role. Change
   nothing of its visibility.
4. Delete the token.

## Preparing the server

A server with a recent Debian or Ubuntu, at least 4 GB of RAM (size it by the sessions: `MAX_SESSIONS`),
and a DNS name that points to it.

1. **Docker Engine 28 or later** with the Compose plugin, from Docker's own packages. Older engines let
   other machines of the local network reach a port published on the loopback. A user that may run
   `docker` is as powerful as `root`.
2. **Firewall:** allow in only SSH, `80` and `443` (`ufw default deny incoming`). Docker publishes ports
   around `ufw`, so what protects the gateway is that its only port is on `127.0.0.1`.
3. **Updates:** turn on unattended security upgrades (`unattended-upgrades` on Debian and Ubuntu). The
   image gets its own fixes only when it is rebuilt (see "Updating").
4. **Caddy**, from its official packages, on the same server. Copy `deploy/Caddyfile` to
   `/etc/caddy/Caddyfile`, put the real name in that copy and reload it (`systemctl reload caddy`). It
   gets the certificate, passes WebSocket and answers `404` for `/metrics` from outside.

## The production stack

`docker-compose.prod.yml` runs the gateway, PostgreSQL and Redis. `deploy/compose.sh` is `docker compose`
on that file, with the env file and the week of the build that every command needs.

1. In the root of the checkout, create `.env.production.local` readable by its owner only
   (`install -m 600 deploy/prod.env.example .env.production.local`) and fill the required values. Git and
   Docker ignore the file. With the Caddy of above set `TRUST_PROXY_HOPS=1`: the client address (the
   allowlist of a key and the rate limit) is then read from `X-Forwarded-For`, which is only safe while
   **nothing but the proxy can reach the port of the gateway**.
2. Build and start:

   ```bash
   deploy/compose.sh up -d --build --wait
   deploy/compose.sh ps
   ```

3. Schedule the backups (below) and run one restore on another machine before you rely on them.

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
  notifies you. Watch `deploy/compose.sh ps`, or `/ready` and the disk from your own monitoring.
- **Sizing `REDIS_MAXMEMORY`:** well above `SEND_QUEUE_MAX_BYTES_TOTAL` plus
  `WEBHOOK_QUEUE_MAX_BYTES_TOTAL` (256 MiB each by default) plus `WEBHOOK_HELD_EVENTS_MAX_BYTES`
  (128 MiB), with room for what has no byte budget (finished jobs, deliveries with no row). Leave the
  host memory for the browsers, PostgreSQL and the copy Redis makes while it rewrites its AOF.
- **`POSTGRES_PASSWORD`** is applied when the database is created. Changing the file later does not change
  the database: run `ALTER ROLE gateway PASSWORD …` too.
- **Outgoing traffic** is not restricted by Compose: it cannot filter by destination. The server does it,
  see the next section.
- **Never** run `deploy/compose.sh down --volumes` unless you mean to delete the saved logins, the
  database and the queues.

`scripts/smoke-compose.sh <image>` brings both compose files up with a built image, in projects of its own
that it removes afterwards, and runs a backup and a restore of the production one; CI runs it on every
pull request.

## Filtering the outgoing traffic

The browser of a session reaches whatever its container can, including the metadata address of a cloud
server (`169.254.169.254`, which hands out credentials), the private networks around the server and the
services of the server itself. Close them before real traffic
([ADR 0037](adr/0037-filter-the-outgoing-traffic-on-the-server.md)).

**First, see that something is there to close.** With the stack up and no rule installed, run the probes
below: a target that does not answer now proves nothing later.

```bash
# host port: a port that listens on the server (SSH here); the address is the public one of the server
probe() {
  deploy/compose.sh exec -T api node -e "require('node:net').connect({ host: '$1', port: $2, timeout: 3000 })
    .on('connect', () => { console.log('OPEN'); process.exit() })
    .on('timeout', () => { console.log('closed'); process.exit() })
    .on('error', () => { console.log('closed'); process.exit() })"
}
probe 169.254.169.254 80      # on a cloud server with a metadata service
probe SERVER_ADDRESS 22       # the server itself
probe PRIVATE_ADDRESS PORT    # a machine of a private network, if there is one
```

Then install the rules. Root runs the script from a copy of its own, never from the checkout:

```bash
sudo install -o root -g root -m 755 deploy/egress-firewall.sh /usr/local/sbin/wwebjs-egress-firewall
sudo cp deploy/egress-firewall.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now egress-firewall
sudo wwebjs-egress-firewall check      # once the stack is up
```

Run the probes again: each must now answer `closed`.

| What leaves | Rule |
| --- | --- |
| Public addresses (WhatsApp, webhooks, media) | open |
| Private, shared and reserved IPv4 ranges, the same the SSRF guard refuses | refused, unless `EGRESS_ALLOW` names the target |
| Metadata and link-local addresses | refused, whatever `EGRESS_ALLOW` says |
| Anything new towards the server itself | refused, unless `EGRESS_ALLOW` names the target; the reverse proxy still reaches the gateway |
| PostgreSQL and Redis of the stack | open: the gateway needs them |
| DNS, port 53, to the resolvers of the server | open |
| IPv6 | refused: the networks of the stack have none |

- Settings go in `/etc/wwebjs-gateway/egress.env`, one `NAME=value` per line; the script reads that file
  itself, at boot and by hand, and refuses a line it does not know.
- **Apply a changed setting** with `sudo systemctl reload egress-firewall`. Never `restart` or `stop` the
  unit unless you mean to restart or stop Docker, and every session with it.
- **`EGRESS_ALLOW`** is a space separated list of `address[/prefix][:port]`. A private webhook receiver or
  media host needs it **and** the allowlist of the gateway (`WEBHOOK_PRIVATE_HOST_ALLOWLIST`,
  `MEDIA_PRIVATE_HOST_ALLOWLIST`); so does a `PROXY_URL` on a private address. Addresses only, no names.
- **`EGRESS_DNS`** lists the resolvers. Unset, they are read from the server as Docker does. If containers
  cannot resolve names after the rules are in place, set it.
- The unit runs before Docker, and Docker does not start while it fails. The addresses of the resolvers are
  read at that moment: set `EGRESS_DNS` if the server learns them later.
- Run `check` after an upgrade of Docker, a change of the firewall of the server and a reboot. It fails when
  another tool has put a rule above the jumps; `reload` puts them first again.
- **Not closed:** the gateway container still reaches PostgreSQL and Redis, over their own network: both ask
  for a password, which a taken-over gateway holds.
- After an update of the checkout, `install` the script again and `reload`.

## Backups

`deploy/backup-sessions.sh` ([backup-restore](backup-restore.md)) stops the gateway for the time of the
copy, encrypts to your public key and sends the result to another machine. Prepare the user that owns the
checkout and may run `docker` (here `deploy`; the names are placeholders):

```bash
install -d -m 700 -o deploy -g deploy /var/backups/gateway
sudo -u deploy gpg --import backup-public-key.asc      # the public half only
sudo -u deploy gpg --list-keys --fingerprint           # the 40 characters, without spaces
sudo -u deploy ssh-keygen -t ed25519                   # authorize it on the backup machine, and
sudo -u deploy ssh backup@backup.example.com true      # accept its host key once, after checking it
```

Run the script once by hand as that user, then schedule it:

```text
# /etc/cron.d/gateway-backup
MAILTO=operator@example.com
17 3 * * * deploy cd /opt/wwebjs-gateway && BACKUP_DIR=/var/backups/gateway BACKUP_GPG_RECIPIENT=<fingerprint> BACKUP_OFFBOX_TARGET=backup@backup.example.com:gateway deploy/backup-sessions.sh >/dev/null
```

A good run with a target writes only to stdout, and warnings and errors go to stderr, so cron mails what
needs a person, when the server can send mail.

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
  of the shutdown ([sessions](sessions.md), [send-queue](send-queue.md)). Docker's default of **10
  seconds kills a gateway that is closing its sessions**; the compose files give 40. A restart restores the sessions
  one after another (`SESSION_START_STAGGER_MS`), without a QR code when the volume is intact.
- Restart policy: let the supervisor restart the process when it exits. An invalid environment, or a
  Postgres or Redis that cannot be reached at start, ends the process with a message on stderr and exit code
  1.
- After the start: watch `/ready` and `gw_sessions{status="ready"}`, and load `ops/prometheus-alerts.yml`
  into Prometheus ([metrics](metrics.md), [operations](operations.md)).

## Updating

```bash
deploy/backup-sessions.sh        # with the variables of "Backups": always before a migration
git pull --ff-only
deploy/compose.sh up -d --build --wait
```

The gateway stops (the sessions keep their login; the shutdown does not log them out), starts, and the
entrypoint migrates the database. Do it at least once a week even with nothing new in the repository: the
build takes the Debian fixes of the week, Chromium among them. The rollback of a migration is the script of
the same name in `prisma/rollbacks/`; the rollback of the gateway is the previous commit, built again
([upgrading](upgrading.md)).

One effect happens once, and only to a deployment older than pull request #72: the deliveries that it had
queued count as having no job in the first sweep after the update ([webhooks](webhooks.md)).

## Not available yet

| Missing                                                                       | Step   |
| ----------------------------------------------------------------------------- | ------ |
| This guide, the backup and the restore verified end to end on a real server   | 11.5   |
| The firewall of the outgoing traffic, verified on a real server               | 11.5   |
| Deploying the published image, and rolling back to one                        | 11.6   |
| The choice of host                                                            | The owner, `docs/TDD.md` §11 |

Never put the gateway in front of real conversations from the development compose: it has public default
credentials.
