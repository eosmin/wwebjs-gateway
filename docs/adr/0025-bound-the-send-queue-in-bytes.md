# ADR 0025: the send queue is bounded in bytes and a job that ended keeps no file

Status: Accepted (2026-12-03)

## Context

A send job carries its media as base64 (up to about 43 MB) and Redis runs with `noeviction` (BullMQ requires it). The queue was
capped by number of jobs only, so a full queue, or an hour of finished jobs, could fill Redis, which then refuses writes, locks
included.

## Decision

- Two byte limits, per session and for the gateway, next to the limits in jobs. A send that does not fit is `429 SEND_QUEUE_FULL`.
- The load is read from Redis at each admission (the ids of the pending jobs and `HSTRLEN` of their data), never kept as a counter
  of its own. Only the sends still being added are counted in memory (one instance by design).
- A job that ended drops its file from Redis as soon as Redis records it as ended, and is marked so that it can never be sent again.
- A refusal of Redis for lack of memory is `503 QUEUE_UNAVAILABLE` with nothing queued on the add, and a wait that repeats only the write of the dispatch mark.

## Consequences

- Reading the load of a session is two round trips to Redis (the ids, then one `HSTRLEN` per pending job, 500 at most by default).
  A send reads it at admission, after its add and when it ends, and once more before a download when it carries media. A refusal by a
  limit of the whole gateway first reads every other session again.
- The defaults (128 MiB, 256 MiB) are not measured against a real host.
- The queue dashboard cannot retry a send with media.

## Alternatives considered

- A byte counter in Redis, incremented on add and decremented at the end: one read, but it drifts after a crash, a job that expires
  or one removed by hand.
- The media outside the job (a key or a file per send): it moves the memory without bounding it, and needs its own cleanup.
- Asking Redis for `used_memory` at admission: it depends on `maxmemory` being set and counts what other queues use.
