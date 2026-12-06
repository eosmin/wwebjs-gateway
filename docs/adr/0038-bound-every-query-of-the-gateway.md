# ADR 0038: every query of the gateway has a time limit

Status: Accepted (2026-12-04)

## Context

A Postgres that is stopped refuses or drops connections, and the gateway handles that. One that is frozen (a paused
container, a lost network path) keeps its sockets open and says nothing. Tried with `docker pause`:

- A query on a connection that was already open waited without end. So did the request, the job or the stage of the
  event pipeline that had made it.
- A query that needed a new connection failed after the 5 s connection timeout with a plain error of `pg` and no code,
  which the gateway answered as `500 INTERNAL` and did not treat as a failure that waiting cures.

## Decision

- `query_timeout` of `pg` is set on the pool of the driver adapter from `DATABASE_QUERY_TIMEOUT_MS` (default 30 000 ms).
- `statement_timeout` is set to twice that, so a server that is only slow or blocked abandons what the client already
  gave up on. Without it the abandoned statements and their locks would pile up, up to a pool per period. The client
  always gives up first, so the gateway never sees the server's error.
- The errors of `pg` for a silent server are told by their exact message, the only thing they carry. All are an outage
  (`503 DATABASE_UNAVAILABLE`, and transient for the workers). "No connection could be had" (`timeout exceeded when
  trying to connect`, `Connection terminated due to connection timeout`) is also safe to repeat for any write.
  `Query read timeout`, `Connection terminated unexpectedly` and `Client has encountered a connection error and is not
  queryable` leave the outcome unknown: a write that counts is not repeated.
- The migrations are run by the Prisma CLI before the gateway starts, on a connection this limit does not touch.

## Consequences

- A freeze longer than the limit now behaves like a stopped database: requests answer `503`, a delivery goes back to
  its queue, a send waits for its turn, an incoming message is published without being stored and its opt-out is held
  (ADR 0024). A shorter one is only a delay.
- A statement the gateway gave up on may still run on the server, and commit, until the server's own limit. This is the
  same unknown outcome as a connection dropped mid-statement.
- The pool destroys the connection of a statement of its own that was cut, so no slot is lost. In a transaction it
  does not: the `ROLLBACK` waits behind the stuck statement, is dropped unsent, and Prisma releases the connection as
  clean, so the next statements ran inside the dead transaction and never committed. The gateway therefore owns the
  `pg.Pool` and closes any connection that is released inside a transaction.
- A query that is legitimately longer than the limit fails. None is known. The purges of the retention job were the
  largest, and they now delete in batches of 1000 rows (`purgeInBatches`), so none is one long statement; a failed run
  keeps what its earlier batches deleted.
- A connection pooler between the gateway and Postgres must accept `statement_timeout` as a startup parameter
  (PgBouncer needs it in `ignore_startup_parameters`, which also drops the server's limit). No stack of the repository
  has one.
- A keyed send whose claim is cut and commits late leaves the key claimed with no job: a repeat answers as in progress
  until the claim is taken for lost, and then `UNKNOWN_OUTCOME`. Nothing is sent twice.
- An upgrade of `pg` that renames a message, or changes what a release does, is caught by `postgres-frozen-chaos`, not by
  the compiler.

- The pool sets the TCP keepalive (first probe after 10 s idle). A connection lost without a reset (a cable, a firewall
  that dropped its state) is closed by the kernel while it is idle, instead of being found by the first query on it
  after the bound. Node cannot set the interval or the count of probes, so on Linux the detection takes about 11
  minutes more; it does not help against a frozen server, whose kernel still answers.

## Alternatives considered

- `statement_timeout` alone: the server enforces it, so a frozen server never does.
- A limit around each call: every new query would have to remember it.
- `keepAlive` alone: a paused process still has a kernel that answers the probes.
- A fixed limit: a host with a large database may need a longer one without a new build.
