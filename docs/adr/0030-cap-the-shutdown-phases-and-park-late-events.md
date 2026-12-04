# ADR 0030: cap the shutdown phases and park the events of the messages kept back

Status: Accepted (2026-12-04)

## Context

Four limits of the graceful shutdown were left open. HTTP still took requests while the send queue
drained. Every wait of the shutdown had its own bound, but they ran one after another and added up to far
more than the 30 s hard exit (a delivery or retention worker alone could wait 30 s), so a stuck
dependency meant the process was cut before the sessions were destroyed and `seq` saved. And an incoming
message that arrived after the order buffers were flushed waited for the next run, while the events about
it (reaction, edit, revoke, ack), which are not stored, went out at once, before their message.

## Decision

1. **No new work from the first stop signal.** An `onRequest` hook answers `503 SHUTTING_DOWN` with
   `Retry-After` and `Connection: close` to every request but the three probes, and the socket command
   dispatcher refuses the same way. The server and the sockets stay open: probes keep answering and the
   consumers receive the results of the work in flight.
2. **Three phases with a cap each** (`SHUTDOWN_PHASE_MS`: work 17 s, consumers 5 s, close 7 s). The flush
   and the send drain run together. The delivery and retention workers stop beside the dispatcher with 3 s
   for a job in hand, and the sessions get 4 s in all to come down. A phase that fails or runs out is
   logged, the next one still runs, and the exit code is 1.
3. **Late events are parked in Redis** (`parked:<session>:<message id>`, seven days) and published right
   after their message, in the order and under the names they arrived with, by the replay of the next
   `ready`. A message whose list cannot be read waits for the next replay of its chat. A message that
   could not be stored, and one of our own, is published even after the flush, because no later run
   could. A pipeline opened after the flush (a reconnect during the send drain) keeps its incoming
   messages back too.

4. **Puppeteer handles no stop signal** (`handleSIGINT`, `handleSIGTERM`, `handleSIGHUP` off). Its
   defaults closed the browser on `SIGTERM` and `SIGHUP`, under the sends in flight, and called
   `process.exit(130)` on `SIGINT`, skipping the whole graceful shutdown. It still kills the browser
   when the process exits.

## Consequences

- With the paged recovery (ADR 0029): what waits in memory for a message no page has read is parked at the
  shutdown too (of a twin only its name), and a page whose parked lists cannot be read is read again.
- A delivery attempt or a retention run that takes more than 3 s at shutdown is cut and made again by the
  next run (at least once, as before). The delivery worker allows five stalls, so deploys in a row do not
  turn a slow attempt into a dead letter.
- Deleting a session deletes its parked lists with its other Redis keys.
- A request refused with `SHUTTING_DOWN` did nothing; the sender of an inbound hook has to retry it.
- The parked lists hold message content, also with `STORE_MESSAGE_BODIES=false`, until they are published
  or expire.
- The events are lost, as every follower is on a crash, when Redis cannot take the write.

## Alternatives considered

- Close the listening socket on the signal: `/ready` and `/metrics` would stop answering, and the Socket.IO
  consumers share the server.
- Keep publishing the late events at once: nothing is lost, but a consumer sees an edit or a revoke of a
  message it never received.
- Drop them: the order holds, and a revoke or an edit is lost for good.
- A column or a table in Postgres: it needs a migration and a retention rule for data that normally lives
  a few seconds; Redis already holds queued events with content, and it expires them by itself.
- One shared deadline handed to every wait: every hook of Nest would have to receive it.
