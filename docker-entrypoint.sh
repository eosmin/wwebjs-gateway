#!/bin/sh
set -eu

: "${DATABASE_URL:?DATABASE_URL is not set: the database cannot be migrated without it}"

# A migration that is cut short stays recorded as failed and blocks every later start until someone
# resolves it by hand. A stop that arrives during it is noted, acted on once the migration has ended,
# and the gateway is not started. The init of the image signals this shell only, not the migration.
stopped=''
# The signals are the ones that stop the gateway
trap 'stopped=yes' TERM INT HUP QUIT USR2

# The schema is migrated before the gateway starts, so a gateway never runs on an old schema
node_modules/.bin/prisma migrate deploy

# From here a signal ends the shell again, so none can be noted after the test below and then lost
trap - TERM INT HUP QUIT USR2
if [ -n "$stopped" ]; then
  echo 'stopped during the migration: the gateway is not started' >&2
  exit 143
fi

# exec: the gateway takes the place of this shell, so SIGTERM reaches it and starts its graceful
# shutdown
exec node dist/main.js
