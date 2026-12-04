# ADR 0035: the delivery queue is bounded in bytes, and what does not fit loses its file first

Status: Accepted (2026-12-04)

## Context

ADR 0025 bounded the send queue. A delivery job of a webhook in `inline` mode carries its file as base64 too, one job per
webhook and event, with no cap in number: a consumer that is down could fill the Redis that every queue, the sequence
counters and the dedupe keys share, and a finished job kept its file for an hour.

## Decision

- Two byte limits on the jobs that have not ended: per webhook (`WEBHOOK_QUEUE_MAX_BYTES_PER_WEBHOOK`, 64 MiB) and for
  all of them (`WEBHOOK_QUEUE_MAX_BYTES_TOTAL`, 256 MiB).
- A delivery that does not fit is queued without its file (the receiver has the `downloadUrl`). If it still does not
  fit, nothing is added and its row becomes a dead letter that says why, which `retry` and `retry-failed` send.
- A delivery with no row is the only copy of the event: it is always queued, without its file. A ping, a QR and a
  pairing code are small and are never held back (a ping is also what ends the pause of ADR 0034).
- The count is a ledger in memory. Redis is the truth: it is read before the first delivery after a start, and again,
  at most once a second, before anything is held back. Only the ids and `HSTRLEN` of unknown jobs are read. The id of a
  job names its webhook, so no job is loaded for it.
- A job that ends gives its room back and drops its file from Redis.

## Consequences

- A receiver that is down gets, past the limit, deliveries without files, and later nothing until the operator runs
  `retry-failed`.
- A normal delivery costs no extra read. While a limit is reached, one read of all the pending ids a second.
- Webhooks that are down share the total: enough of them leave the healthy ones without room for files.
- A job queued before ids named the webhook counts for the total only.
- The defaults are not measured against a real host.

## Alternatives considered

- Reading the load of Redis at every admission, as the send queue does: that queue holds 500 jobs by default, this one
  as many as the events of an outage.
- A counter in Redis: it drifts after a crash or a job removed by hand (ADR 0025).
- Sending to the dead letters at once, without trying without the file: the receiver would miss an event it can have.
- Waiting for room: the dispatcher would hold events in memory.
