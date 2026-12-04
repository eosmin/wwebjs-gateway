#!/usr/bin/env bash
# Backup of the production stack: the PostgreSQL database and the data of the gateway (the saved
# logins and the saved WhatsApp Web pages), both taken while the gateway is stopped, so that they
# describe the same moment. The gateway is started again as soon as the copies are on disk.
#
# A SAVED LOGIN IS THE WHATSAPP ACCOUNT. Nothing is written unencrypted: both copies go through gpg
# to a public key whose private half should not be on this server.
#
#   BACKUP_DIR=/var/backups/gateway BACKUP_GPG_RECIPIENT=<fingerprint> deploy/backup-sessions.sh
#
# BACKUP_DIR             absolute folder outside the checkout (required)
# BACKUP_GPG_RECIPIENT   full fingerprint of a public key in the keyring of this user (required)
# BACKUP_OFFBOX_TARGET   rsync destination off this machine, for example user@host:folder
# BACKUP_KEEP_DAYS       local backups older than this are removed (14)
#
# docs/backup-restore.md. The restore is deploy/restore-sessions.sh.
set -euo pipefail
umask 077

fail() {
  echo "backup: $*" >&2
  exit 1
}

root=$(cd "$(dirname "$0")/.." && pwd -P)
# Quiet: cron mails whatever is written, so only what needs a person may be
compose() {
  "$root/deploy/compose.sh" --progress quiet "$@"
}
recipient=${BACKUP_GPG_RECIPIENT:-}
keep_days=${BACKUP_KEEP_DAYS:-14}

case "${BACKUP_DIR:-}" in
  /*) ;;
  *) fail 'set BACKUP_DIR to an absolute folder outside the checkout' ;;
esac
[ -n "$recipient" ] || fail 'set BACKUP_GPG_RECIPIENT: a backup is never written unencrypted'
# A name or an address can match more than one key, and gpg would pick one of them without a word
[[ "$recipient" =~ ^([0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})$ ]] ||
  fail 'BACKUP_GPG_RECIPIENT is the full fingerprint of the key (gpg --list-keys --fingerprint)'
case "$keep_days" in
  '' | *[!0-9]* | 0*) fail 'BACKUP_KEEP_DAYS is a number of days, 1 or more' ;;
esac
# --trust-model always: the recipient is the operator's own key, named by its fingerprint
encrypt() {
  gpg --batch --trust-model always --recipient "$recipient" --encrypt
}
# Tried for real: a key that expired or cannot encrypt must be found before the gateway is stopped
echo probe | encrypt >/dev/null ||
  fail "nothing can be encrypted to $recipient: is its public key in the keyring of this user, and valid?"

mkdir -p "$BACKUP_DIR"
dir=$(cd "$BACKUP_DIR" && pwd -P)
case "$dir/" in
  "$root"/*) fail "BACKUP_DIR is inside the checkout ($root): the repository is public" ;;
esac

# One backup or restore at a time: they stop, start and fill the same stack
lock="$root/.deploy.lock"
mkdir "$lock" 2>/dev/null ||
  fail "$lock exists: a backup or a restore runs, or one was killed (then remove that folder)"

work=''
restart=''
start_gateway() {
  [ -n "$restart" ] || return 0
  restart=''
  compose start api || {
    echo 'backup: THE GATEWAY DID NOT START AGAIN: start it with deploy/compose.sh start api' >&2
    return 1
  }
}
cleanup() {
  status=$?
  if [ -n "$work" ]; then rm -rf "$work"; fi
  start_gateway || status=1
  rmdir "$lock" 2>/dev/null || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

checksums() {
  if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

name="gateway-backup-$(date -u +%Y%m%dT%H%M%SZ)"
target="$dir/$name"
[ ! -e "$target" ] || fail "$target already exists"
work="$target.partial"
mkdir "$work"

# Set before the stop: a stop that fails half way is followed by a start too
# Assigned first, so that a state that cannot be read ends the script. A gateway that restarts or is
# paused is not a stopped one
state=$(compose ps --status running --status restarting --status paused --quiet api) ||
  fail 'cannot tell whether the gateway runs: nothing was copied'
if [ -n "$state" ]; then
  restart=yes
  compose stop api
fi

compose exec -T postgres pg_dump -U gateway -d gateway --format=custom |
  encrypt >"$work/postgres.dump.gpg"

# Read through a container of the gateway, which mounts the volume. Left out: the quarantine, logins
# that were moved aside on purpose, and the profiles of the probe, which hold no account (their exact
# name only: a session of an older id that starts the same way is a real login)
hex='[0-9a-f]'
probe="session-probe-$hex$hex$hex$hex$hex$hex$hex$hex$hex$hex$hex$hex"
compose -f deploy/no-container-log.yml run --rm --no-deps -T --entrypoint tar api -C /data \
  '--exclude=wwebjs_auth/.quarantine' "--exclude=wwebjs_auth/$probe" \
  -czf - wwebjs_auth wwebjs_cache |
  encrypt >"$work/data.tgz.gpg"

(cd "$work" && checksums postgres.dump.gpg data.tgz.gpg >SHA256SUMS)
mv "$work" "$target"
work=''
# A gateway that does not start again is reported at the end: the backup still has to leave the machine
started=yes
start_gateway || started=''
echo "backup: $target"

if [ -n "${BACKUP_OFFBOX_TARGET:-}" ]; then
  rsync -a -- "$target" "$BACKUP_OFFBOX_TARGET/" ||
    fail "the copy to the off-box target failed: $target is on this machine only"
else
  echo 'backup: BACKUP_OFFBOX_TARGET is not set, so this backup is on this machine only' >&2
fi

# Only after a new backup exists, and only folders with the name this script gives
find "$dir" -mindepth 1 -maxdepth 1 -type d \
  -name 'gateway-backup-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z' \
  -mtime +"$keep_days" ! -name "$name" -exec rm -rf {} +

[ -n "$started" ] || exit 1
