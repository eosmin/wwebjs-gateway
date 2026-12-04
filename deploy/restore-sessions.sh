#!/usr/bin/env bash
# Restores a backup of deploy/backup-sessions.sh into an EMPTY production stack: an empty database and
# an empty data volume, with the gateway stopped. It overwrites nothing and it does not start the
# gateway: check the result first. The private key of the backup has to be in the keyring of this user.
#
#   deploy/restore-sessions.sh /var/backups/gateway/gateway-backup-<stamp>
#
# NEVER restore a copy of the logins while the original still runs. docs/backup-restore.md.
set -euo pipefail

fail() {
  echo "restore: $*" >&2
  exit 1
}

[ "$#" = 1 ] || fail 'usage: deploy/restore-sessions.sh <folder of a backup>'
root=$(cd "$(dirname "$0")/.." && pwd -P)
compose() {
  "$root/deploy/compose.sh" "$@"
}
folder=$(cd "$1" && pwd -P) || fail "there is no folder $1"
for file in SHA256SUMS postgres.dump.gpg data.tgz.gpg; do
  [ -f "$folder/$file" ] || fail "$folder is not a backup: $file is missing"
done

checksums() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}
decrypt() {
  gpg --quiet --decrypt -- "$folder/$1"
}

# Everything that can be checked is checked before anything is written
(cd "$folder" && checksums -c SHA256SUMS >/dev/null) || fail 'the files do not match SHA256SUMS'
for file in postgres.dump.gpg data.tgz.gpg; do
  decrypt "$file" >/dev/null || fail "$file cannot be decrypted (is the private key here?)"
done

# One backup or restore at a time: a scheduled backup must not copy a half restored stack
lock="$root/.deploy.lock"
mkdir "$lock" 2>/dev/null ||
  fail "$lock exists: a backup or a restore runs, or one was killed (then remove that folder)"
writing=''
finish() {
  status=$?
  if [ "$status" != 0 ] && [ -n "$writing" ]; then
    echo 'restore: it did not finish: do not start the gateway. Empty the database and the data' >&2
    echo 'restore: volume again and repeat (docs/backup-restore.md)' >&2
  fi
  rmdir "$lock" 2>/dev/null || true
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

state=$(compose ps --status running --status restarting --status paused --quiet api) ||
  fail 'cannot tell whether the gateway runs: nothing was written'
[ -z "$state" ] || fail 'the gateway is running: stop it first (deploy/compose.sh stop api)'
compose up --detach --wait postgres redis

database() {
  compose exec -T postgres "$@"
}
# The saved logins go through its input: nothing of it may reach the log of Docker
data() {
  program=$1
  shift
  compose -f deploy/no-container-log.yml run --rm --no-deps -T --entrypoint "$program" api "$@"
}

tables=$(database psql -U gateway -d gateway -tAc \
  "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')")
[ "$tables" = 0 ] || fail "the database is not empty ($tables tables): nothing was written"
# The image creates the two folders; anything inside them is somebody's data
found=$(data find /data -mindepth 2 -print -quit)
[ -z "$found" ] || fail 'the data volume is not empty: nothing was written'

keys=$(compose exec -T redis redis-cli dbsize)
[ "$keys" = 0 ] || echo "restore: Redis holds $keys keys: queued sends in it will go out" >&2

writing=yes
# One transaction: the database is restored whole or not at all
decrypt postgres.dump.gpg |
  database pg_restore -U gateway -d gateway --no-owner --exit-on-error --single-transaction
decrypt data.tgz.gpg | data tar -C /data -xzf -

writing=''
echo 'restore: done. The database is as old as the backup: check the suppression list, the API keys and'
echo 'restore: the webhooks (docs/backup-restore.md), then start the gateway: deploy/compose.sh up -d --wait'
