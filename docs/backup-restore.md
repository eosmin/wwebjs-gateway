# Backup and restore

What holds state, what is lost if each piece is lost, and how to copy and restore it. For the stack of
`docker-compose.prod.yml` the repository has two scripts, `deploy/backup-sessions.sh` and
`deploy/restore-sessions.sh`; CI runs both against that stack, restore into empty volumes included, on
every pull request. **They have not been run on a real server yet** (step 11.5 of the plan). The
requirements of the deployment are in [deploy-vps](deploy-vps.md) and
[deploy-railway](deploy-railway.md).

**A backup of the saved logins is a copy of the WhatsApp accounts.** Whoever holds it can use them. Encrypt
it, keep it where only the operator can read it, never put it in the repository, in a chat or in a
ticket, and delete the copies you no longer need.

## What holds what

| Where                              | What it holds                                                                  | If it is lost                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `WWEBJS_DATA_PATH` (`/data/wwebjs_auth` in the image) | One folder per session, `session-<id>`: the saved login. A `.quarantine` folder holds the logins the gateway moved aside ([sessions](sessions.md)), and `.held-optouts` the opt-outs Redis did not take, with chat ids ([safety](safety.md)); it is normally empty or absent | **Every session asks for a QR code again.** There is no way to recover a login that was never copied |
| `WWEB_CACHE_PATH` (`/data/wwebjs_cache`) | The saved WhatsApp Web pages, among them the one you pinned with `WWEB_VERSION` ([upgrading](upgrading.md)) | Nothing is lost that cannot be made again, except a pinned page that is no longer served by WhatsApp |
| PostgreSQL                         | Sessions (status, `linkedAt`, `seqHighWater`, settings), API keys (hashes), webhooks and their secrets, the delivery history, inbound hooks, the stored messages, idempotency keys, the **suppression list** | See below |
| Redis                              | The send queue, the delivery queue, the retention jobs, the dedupe keys, the `seq` counters, the replay stream of the events, the caches | See below |
| `ADMIN_API_KEY`, `METRICS_TOKEN`   | The environment of the deployment, never the repository                          | Set new ones; database keys keep working                           |

### If PostgreSQL is lost

The gateway starts on an empty database after the migrations, but everything it knew is gone:

- **API keys** stop working (only `ADMIN_API_KEY` does), and every application has to receive a new one
  ([authentication](authentication.md)).
- **Webhooks** and their secrets are gone: every receiver needs a new webhook and a new secret
  ([webhooks](webhooks.md)).
- **The suppression list** is gone, which includes people who asked not to be contacted
  ([safety](safety.md)). This is the loss with consequences for them, so restore it before you send
  again.
- Stored messages, the delivery history and the idempotency keys are gone, and the warm-up of the send
  policy starts again, because it counts from `linkedAt` of the session.
- The saved logins on disk are untouched, and a session created again with **the same id** reuses the
  login of its folder ([sessions](sessions.md)).

### If Redis is lost

Sessions, keys and webhooks are intact, because they live in Postgres. What is lost is what was in flight:

- **Queued sends** disappear. Their `Idempotency-Key` rows in Postgres stay `pending` and close as
  `UNKNOWN_OUTCOME` after five minutes: the caller has to look at the chat before it sends again
  ([send-queue](send-queue.md)).
- **Deliveries that were waiting for a retry** lose their job; the sweep (every 10 minutes) moves them to
  the dead letters, from where `retry-failed` sends them ([webhooks](webhooks.md)).
- **`seq` does not go back.** The counter is lifted above the bound reserved in Postgres when a session
  starts, so a restore of Redis from an older copy cannot make an event reuse a number
  ([sessions](sessions.md)). It can skip.
- The replay stream is gone: a socket that reconnects cannot replay what it missed
  ([websocket](websocket.md)).
- The Redis dedupe keys are gone. `message` and `message_create` have a durable twin in Postgres; the
  other events are published at least once and may repeat after a reconnect ([ordering](ordering.md)).

Redis runs with AOF so that a restart of Redis alone loses almost nothing. A backup of Redis is rarely
worth restoring: a copy that is hours old holds queues that are stale.

## Taking a backup

`deploy/backup-sessions.sh` stops the gateway, dumps PostgreSQL (`pg_dump`, custom format) and packs
`/data/wwebjs_auth` and `/data/wwebjs_cache` in the same stopped window, so that the database and the
logins describe the same moment, and starts the gateway again as soon as both are on disk. **The gateway
is down meanwhile.** Stopping it destroys the clients without logging out, so the sessions keep their
login ([sessions](sessions.md)). PostgreSQL and Redis keep running.

- **Nothing is written unencrypted.** Both copies go through `gpg` to a public key. Make the key pair on
  your own machine, import only the public key on the server (`gpg --import`) and name it by its
  fingerprint: whoever takes the server then cannot read the backups. Without the private key a backup is
  lost, so keep it, and its passphrase, in two safe places.
- **Left out:** the `.quarantine` folder (logins the gateway moved aside, which cannot be restored from a
  backup afterwards) and the profiles of the probe (`session-probe-` followed by exactly 12 hexadecimal digits; any other folder is a
  session and is copied), which hold no account.
- **Not in a backup:** Redis (see above) and `.env.production.local`. Keep the settings and secrets of
  that file in your password manager; a restored server may also take new ones.

```bash
BACKUP_DIR=/var/backups/gateway \
BACKUP_GPG_RECIPIENT=<fingerprint of your public key> \
BACKUP_OFFBOX_TARGET=backup@backup.example.com:gateway \
deploy/backup-sessions.sh
```

| Variable               | Meaning                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `BACKUP_DIR`           | Absolute folder outside the checkout (required)                                              |
| `BACKUP_GPG_RECIPIENT` | Full fingerprint of the public key to encrypt to, in the keyring of the user that runs the script (required) |
| `BACKUP_OFFBOX_TARGET` | `rsync` destination on another machine. Unset, the backup stays on this one, and is lost with it |
| `BACKUP_KEEP_DAYS`     | Local backups older than this are removed after a new one (14)                               |

Each run makes `gateway-backup-<UTC time>/` with `postgres.dump.gpg`, `data.tgz.gpg` and `SHA256SUMS`,
readable by its owner only. The script exits with an error, and keeps no half backup, when a step fails;
it also fails when the off-box copy fails, and then removes nothing old. A backup and a restore
never run at the same time: after one that was killed, remove `.deploy.lock` in the checkout. The
logins pass through a one-off container whose output Docker is told not to keep
(`deploy/no-container-log.yml`).

**On the other machine,** give the key that `rsync` uses the right to add files and, where the system
allows it, not to delete them, and apply a retention of its own there: the script removes local copies
only.

**How often.** The interval between backups is how much you can lose, and an old copy of a login can be
refused by WhatsApp. Daily is the plan (TDD §6.14); nothing schedules it or tells you that it failed, so
put it in cron ([deploy-vps](deploy-vps.md#backups)) and watch its exit code. The project makes no
promise about recovery point or recovery time: they are the ones of your schedule and your restore.

## Restoring

`deploy/restore-sessions.sh <folder of a backup>` restores into an **empty** stack: the database without
tables, the data volume without files, the gateway stopped. It checks `SHA256SUMS`, that both files can be
decrypted and those three conditions **before it writes anything**, and it never overwrites.

1. On a new server, follow [deploy-vps](deploy-vps.md) up to `.env.production.local`, then build the
   image: `deploy/compose.sh build`. Do not start the gateway.
2. Copy the folder of the backup to the server and import the private key
   (`gpg --import`). Remove it again when you are done.
3. Run `deploy/restore-sessions.sh /path/to/gateway-backup-<UTC time>`. The database is restored in one
   transaction. If the script says that it did not finish, do not start the gateway: empty both volumes
   and repeat.
4. Check the result, then start: `deploy/compose.sh up -d --wait`. The entrypoint applies any migration
   that the dump did not have, and the sessions with `autoStart` on that were linked before come back one
   after another (`SESSION_START_STAGGER_MS`). Check `/ready` and the status of each session.

To restore over a server that still holds data, you must delete that data first
(`deploy/compose.sh down --volumes` deletes the saved logins, the database **and the queues**): take a
backup before, and be sure you mean it. If only PostgreSQL or only the data volume is removed, Redis keeps
its queued sends and they go out when the gateway starts; the script says how many keys Redis holds.

**The database comes back as old as the backup.** Before you start the gateway, or before anything sends:

- **Opt-outs recorded since are gone.** Add them again to the suppression list ([safety](safety.md)):
  those people asked not to be contacted.
- **Idempotency keys are gone:** a client that retries an old request may send it a second time.
- **API keys and webhook secrets revoked or rotated since are valid again.** Revoke them again.

What to expect:

- A session whose copy of the login is **current** returns to `ready` with no QR code. If WhatsApp
  refuses an old copy (the device was unlinked on the phone, or the login moved on), the session
  fails to start (`initialize failed`), and the account may have to be linked again with a QR code: what
  the gateway does with a login that WhatsApp refuses, including moving it to `.quarantine`, is in
  [sessions](sessions.md). The drill of CI restores marker files, not a real login: no restored login has
  been checked against WhatsApp yet.
- **Never run a restored copy while the original still runs.** Two clients on one login
  conflict: WhatsApp Web reports the `CONFLICT` state ([sessions](sessions.md)).
- A migration is undone, if you must, with the script of the same name in `prisma/rollbacks/`, run
  against the database by hand and newest first.

## Without the production compose

On another platform the same two copies are taken with the standard tools, with the gateway stopped:
`pg_dump --format=custom` of the database, and a `tar` of `/data` without `wwebjs_auth/.quarantine` and
the probe profiles (the same exact names as above, never a wider
`session-probe-*`), both encrypted before they leave the host. Restore into an empty database
(`pg_restore --no-owner --exit-on-error --single-transaction`) and an empty folder that belongs to the
user of the gateway (`node` in the image). This path has not been run as a drill.

## Not available yet

| Missing                                                     | Step |
| ----------------------------------------------------------- | ---- |
| The backup and the restore run on a real server             | 11.5 |
| A restored login checked with a real account                | 12.3 |
| The choice of host and of its snapshot mechanism            | The owner, `docs/TDD.md` §11 |
