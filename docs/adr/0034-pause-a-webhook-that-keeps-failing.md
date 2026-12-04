# ADR 0034: pause a webhook that keeps failing, and keep its deliveries

Status: Accepted (2026-12-04)

## Context

The limit per webhook (`WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK`) kept a failing webhook from delaying the others, but every
event for it still cost one request per attempt up to `WEBHOOK_MAX_ATTEMPTS`, and a backlog of a slow one came back to
the worker every 0.5 to 1 s.

## Decision

- After 20 failed attempts in a row (`WEBHOOK_BREAKER_THRESHOLD`) a webhook is paused. Its jobs go back to the delayed set
  without spending an attempt, and one of them tries it every 60 s (`WEBHOOK_BREAKER_COOLDOWN_MS`).
- A job queued more than an hour ago (`WEBHOOK_BREAKER_MAX_HOLD_MS`) that finds its webhook paused becomes a dead letter,
  only when its pending row can be marked: a job without a row is the only copy of the event and stays.
- A success, a ping that succeeds (a ping is never held), `POST /v1/webhooks/:id/resume`, a change of the webhook or a
  new secret ends the pause.
- The state is in memory. The pause shows in the webhook (`paused`), in the log and in `gw_webhook_pauses_total`.
- A job sent back by the limit per webhook more than 8 times waits longer each further time, up to 8 s plus jitter.

## Consequences

- The pause loses no event: a held delivery is a pending row with a job, and an old one a dead letter that `retry-failed`
  sends. The limit every deferral has stays: if Redis refuses to take the job back eight times, the pass spends an
  attempt, and a job without a row can run out of them.
- The hold is at most 24 h, the shortest retention of the rows, so a held delivery still has its row when it gives up.
- A receiver that is down for longer than the hold needs `retry-failed` afterwards, as it did once the attempts ran out;
  with inline media the dead letter has no file, as before.
- A healthy webhook that rejects 20 events in a row is paused too, and then gets one try a minute until one passes.
- After a pause ends the held jobs return within a pause and a quarter, not at once, and in no particular order.
- A restart forgets the pauses.

## Alternatives considered

- Disabling the webhook: the dispatcher stores nothing for a disabled webhook, so the events of the outage would be lost.
- Sending every delivery of a paused webhook straight to the dead letters: a short outage would need a manual retry.
- Holding without a limit: a webhook nobody fixes would grow the queue until Redis refused every write.
- Keeping the state in Redis or Postgres: one instance by design, and trying again after a restart is harmless.
