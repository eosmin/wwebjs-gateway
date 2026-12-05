# ADR 0039: the held events are bounded in bytes

Status: Accepted (2026-12-04)

## Context

ADR 0023 holds in Redis the events whose webhooks cannot be read, bounded in number
(`WEBHOOK_HELD_EVENTS_MAX`) and not in bytes. A long Postgres outage with large events could fill the
Redis that every queue, the sequence counters and the dedupe keys share. ADR 0035 left it open.

## Decision

- `WEBHOOK_HELD_EVENTS_MAX_BYTES` (128 MiB) bounds the data of the held events: waiting, running,
  waiting for a retry, and failed ones for as long as they are kept. The limit in number stays.
- An event that does not fit is lost, as one over the limit in number: counted as `not_queued` and logged.
- The count is the ledger of ADR 0035, in memory: read from Redis before the first hold after a start,
  and again, at most once a second, before anything is refused. The worker gives the room of a finished
  event back at once.
- A hold waits at most a second for a read, so a slow one leaves time for the add; a read that failed is
  not repeated within a second.
- A read that fails or is late refuses nothing by itself: the event is the only copy, so the decision is made on what
  the ledger knows. Before the first read that works, that is only what this process added; the number
  of events is bounded all along.

## Consequences

- An outage of Postgres can lose events sooner than the limit in number alone would, and Redis keeps room
  for the sends and the deliveries.
- Failed held events take room until they are purged (a day) or removed in the queue dashboard.
- While the limit is reached, one read of all the held ids a second.
- The count is the data of the jobs, not the overhead of Redis. The default is not measured against a real
  host.

## Alternatives considered

- Holding an event without its `raw` data when it does not fit: no other copy of it exists, and the
  receiver could not tell what is missing.
- Dropping the oldest held or failed events to make room: it destroys what was already accepted.
- Leaving the failed ones out of the count: up to 1000 of them, each a whole event, would be unbounded.
- Refusing everything while the size cannot be read: it loses the events the queue exists to keep.
