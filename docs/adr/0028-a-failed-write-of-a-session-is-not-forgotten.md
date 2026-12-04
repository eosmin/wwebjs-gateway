# ADR 0028: what a failed write of a session leaves undone is retried, and never inherited

Status: Accepted (2026-12-04)

## Context

Deleting a session removes its row first and then what Redis holds for it: the send queue, the state of the send policy,
the sequence counter and the dedupe keys. With Redis frozen the call answered `504` although the session was gone, the
leftovers were never tried again, and a discard still on its way could take jobs of a session created afterwards with the
same id. A state of the policy that could not be removed was inherited by that session.

A status of a session that could not be written was only logged: after a `stop` or a `logout` during a database blip the
row still said that the session starts at boot.

## Decision

- Once the row is deleted, `DELETE` succeeds. What could not be discarded is retried (5 s, doubling to 5 minutes) until it
  works or the id is used again.
- Creating a session first discards everything Redis may hold for its id, and refuses with `503 QUEUE_UNAVAILABLE` while it
  cannot. A discard of the queue that has not ended counts as not done: a later one waits for it.
- A write of a session row that failed is kept in memory, merged into the next write of that row, retried with the same
  backoff and tried once more at shutdown. `stop` and `logout` answer `503 DATABASE_UNAVAILABLE` while the row is behind,
  although the browser is closed (and the account unlinked).
- A `LOGOUT` reported by WhatsApp moves the saved login to quarantine like every other login the gateway gives up. Only a
  logout of a `ready` session that was asked through the API deletes it.
- Ids that start with `probe-` cannot be created: they name the throwaway profiles of the stale-login probe, and those
  left behind are removed at boot when no session has the id and the folder is older than an hour.
- A send worker closed because its session was deleted has the Redis connection it duplicated ended and forgotten.

## Consequences

- The retries and the rows that are behind live in memory. A gateway that stops before they succeed leaves the Redis data
  of a deleted session until a session with that id is created, and leaves the row as it was.
- Creating a session needs Redis, and one `SCAN` of the dedupe keys.

## Alternatives considered

- Failing the delete while Redis is down: the row is already gone, so repeating the call answers `404` and nothing retries.
- A table of pending discards: it survives a restart, at the price of a migration and a second source of truth. The
  discard before a create already protects the only thing that can be harmed.
- Failing every command whose status write failed (`start`, `restart`): a start that was not saved is corrected by the next
  transition; only the commands whose effect a boot would undo are refused.
