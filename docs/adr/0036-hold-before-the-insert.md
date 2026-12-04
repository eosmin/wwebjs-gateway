# ADR 0036: an opt-out candidate is held before the insert, on disk when Redis does not take it

Status: Accepted (2026-12-04)

## Context

ADR 0024 held an incoming message only after its insert had failed. A process that died before that lost
the opt-out, and the messages queued behind a slow insert were held by nothing. With Redis away too, the
entry stayed in memory and a restart lost it.

## Decision

- **Before the insert.** The pipeline hands every incoming message to the policy as it arrives, and takes
  the entry back once the message is stored. Messages that share a chat and a text share an entry, which
  leaves when all of them are stored. An entry an earlier process left is only removed by being compared.
- **A claim without a row.** A message the reconciliation finds is not dropped for a taken dedupe key while
  the table does not have it. A live repeat is still dropped on the key alone, but its entry stays.
- **A journal on disk** takes what Redis does not: `WWEBJS_DATA_PATH/.held-optouts/<session>.log`.
  - Data: what the Redis set holds, one entry per line: the chat id (it contains a phone number) and the
    keyed digest of the normalized text. Never a text, whatever `STORE_MESSAGE_BODIES` says.
  - Permissions: folder `0700`, files `0600`, the user of the gateway.
  - Size: at most 10 000 entries per session, so a few MB. One more is refused, logged and counted.
  - A disk that refuses a write (full, read-only): the entry stays in memory, the error code is logged,
    never the line. A file that cannot be read allows no send of its session.
  - Life: an entry leaves when Redis takes it or when its message is stored; no expiry. Deleting the
    session deletes the file, also while Redis does not answer. `logout` and `restart` keep it.
  - Backup: it travels with the saved logins (`deploy/backup-sessions.sh`). Restoring an old one only
    compares those entries again.

## Consequences

- With the keywords in memory, a message that is no keyword costs nothing. One that is, and every short
  one while they are not, costs a write and a delete in Redis.
- An entry can be compared while its message is still on its way, so `chat_suppressed` can be published
  before the message.
- A repeat of an old opt-out is held until its turn shows it is a repeat. A dispatch in between, or a
  process that dies there, can suppress again a chat an operator lifted. It errs towards refusing.
- The volume of the logins holds one more kind of personal data.
- What can still be lost is listed in the plan (step 10.10, what the held opt-out PR left).

## Alternatives considered

- **Store every incoming message in Redis or on disk before the insert:** keeps message content, and a
  second log of everything to maintain.
- **Keep memory and flush it at shutdown:** covers a stop, not a crash, which is how an outage often ends.
- **Refuse every send after a restart until a reconciliation ran:** it reads only some chats, and may
  never run.
