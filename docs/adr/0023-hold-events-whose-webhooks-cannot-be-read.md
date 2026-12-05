# ADR 0023: an event whose webhooks cannot be read is held in Redis

Status: Accepted (2026-12-03)

## Context

The dispatcher reads the enabled webhooks of a session from memory, and from Postgres when the list is not
there: after a start, or after any write to a webhook. With Postgres down that read fails, and the event had
nowhere to go: it was logged and lost. TDD 6.9 asks never to lose a deliverable event because the log is down.

## Decision

The whole event goes to a BullMQ queue of its own (`webhook-held-events`), in the Redis that already keeps
the deliveries. One worker releases the held events, oldest first. While the list cannot be read it rests the
queue and spends no attempt. A released event goes to the webhooks that existed when it happened, with
delivery ids derived from the event and the webhook, so a repeated release makes no second delivery. A read
that takes over 3 seconds holds the event too. `qr` and `code` are not held. At most
`WEBHOOK_HELD_EVENTS_MAX` events wait.

## Consequences

- An outage of Postgres no longer loses events for webhooks, across restarts too (Redis AOF).
- Redis holds one more copy of message data during an outage, bounded in number (and in bytes since
  [ADR 0039](0039-bound-the-held-events-in-bytes.md)).
- Still lost: an event published just before the process dies, one that Redis does not take, one over the
  limit, and a credential. Each is in the plan (step 10.10) or counted as `not_queued`.
- Events published after the database returns can overtake held ones; receivers order by `seq`.

## Alternatives considered

- **Buffer in memory and retry:** unbounded during a long outage, and lost with the process.
- **Serve the last list read:** covers neither a start during the outage nor a list never read.
- **An outbox that stores each event before it is published:** needs Postgres, which is what is down.
- **One deferred job per event in the delivery queue:** would take the delivery slots and read the database
  once per event on every pass.
