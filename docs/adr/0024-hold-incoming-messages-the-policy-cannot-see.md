# ADR 0024: an incoming message the policy cannot see is held in Redis

Status: Accepted (2026-12-03)

## Context

The send policy reads opt-out keywords from the session and keeps the suppression list in Postgres. With
Postgres down an incoming message is published and not stored, and nothing remembered that its sender may
have asked to stop: a send already waiting, or a reply of a bot, could leave once the database returned.
The reconciliation brings such a message back only on `ready`.

## Decision

The pipeline hands a message it cannot store to the policy before publishing it. The policy keeps, in a Redis set per
session without expiry, the chat id and a keyed digest of the normalized text, never the text. Nothing is
kept for a text no keyword can be, or that is not one of the keywords the policy already knows. Every
dispatch of the session first compares what is held with the keywords, puts the matching chats on the
suppression list and only then reads the list; while it cannot finish, it allows nothing. The pipeline does
the same on its retry and on `ready`. A stored message the policy has not seen needs no copy: the dispatch
also reads the pending ones of its chat. At most 10 000 entries wait per session.

When an entry is made, and where it goes without Redis, changed in ADR 0036.

## Consequences

- A contact who asked to stop during an outage gets no send after it, across restarts too (Redis AOF).
- A contact whose text is no keyword is never suppressed: the comparison is the one of a normal message.
- A dispatch reads one more key of Redis and one more indexed query, and one held message that cannot be compared delays every send of its
  session.
- What can still be lost is listed in the plan (step 10.10, what the held opt-out PR left).

## Alternatives considered

- **Hold the text:** simpler to compare, but keeps message content for the whole outage.
- **Compare during the outage and keep only matches:** after a restart the keywords are not known.
- **Block only the chat of a held message:** its id and the id a send uses can differ until the entry is
  resolved, and resolving it all before a dispatch costs one read while nothing is held.
- **Keep it in memory:** lost with the process, which is what an outage often ends in.
