# The send queue

Every message the gateway sends goes through a persistent queue (TDD §6.8). The goal: **a message the API accepted is not lost on a restart, and is never sent twice.**

## How it is built

- One BullMQ queue and one worker per session, named `send-<sessionId>` (BullMQ rejects a colon in a queue name, so the TDD's `send:<sessionId>` is written with a hyphen). The prefix is fixed, so two ids never give the same name.
- The worker has concurrency 1, so the messages of a session leave in the order they were accepted. A wait (policy delay, session not ready, pacing, typing) is done **inside** the job and never by moving the job to the delayed set, because a delayed job loses its place in the line.
- A job holds everything the send needs (chat, content, options, `humanize`, `Idempotency-Key`), and Redis keeps it on disk (AOF). On boot every session gets its worker back, so the jobs the last run left start draining as soon as the session is ready. The worker takes no job until the session manager has read the session rows (`SessionManager.whenLoaded()`, a few milliseconds after boot): before that the manager does not know the sessions yet and would answer `NOT_FOUND` for a session that exists, which would end an accepted message as a final failure. Once the rows are read, a session that is still starting counts as not ready and the job waits for it (see "Not ready" below); `NOT_FOUND` stays reserved for a session that really does not exist, and is never retried. If the rows cannot be read (the database is down at boot), each worker logs an error and reads again every `SEND_NOT_READY_RETRY_MS` until it can; the jobs stay in Redis meanwhile.
- `removeOnComplete` keeps a finished job for 1 h and `removeOnFail` for 24 h, which is how long `GET /v1/sessions/:id/send-jobs/:jobId` can answer.

A send that fails is a **finished** job (its result says `ok: false` and the error), not a failed BullMQ job: BullMQ would retry the second kind.

## What a job goes through

1. **Not ready.** While the session is not `ready` the job waits and looks again every `SEND_NOT_READY_RETRY_MS`. It gives up with `SESSION_NOT_READY` once `SEND_MAX_WAIT_MS` has passed since it first found the session not ready. A job held for hours by a cold-send rule, or one that waited out a restart, gets the whole time again, so a brief blink of the session does not fail it.
2. **Send policy.** `SendPolicyService.admit` answers `allow` (the budgets are spent, once per job: a try after a failure before the dispatch, or after a restart, is judged again without spending them, [ADR 0026](adr/0026-spend-the-send-budgets-once-per-job.md)), `delay` (the worker waits and asks again, in the lane or out of it: see *A send that the policy holds*) or `reject` (the job ends with that code and `details.rule`). A delay beyond `SEND_POLICY_MAX_WAIT_MS` ends as `POLICY_DELAY_EXCEEDED`. See [safety.md](safety.md).
3. **Pacing.** At least `SEND_MIN_INTERVAL_MS` plus a random part up to `SEND_JITTER_MS` between two sends of the session.
4. **Humanize** (only when the request has it): `markSeenFirst`, then the typing or recording state for the requested time (at least `HUMANIZE_MIN_REPLY_DELAY_MS`), renewed every 20 s, and always cleared afterwards, even if the send is given up.
5. **Dispatch.** The job is marked as dispatched in Redis **before** the call to WhatsApp, then `sendMessage` runs (for a forward, `forwardMessage`; it answers nothing, so the job ends without a message; for a `@newsletter` chat, `sendChannelMessage`, which takes text or one media file with its caption and mentions).

## When the outcome is unknown

Only a failure *proven* to happen before the dispatch is retried: `WaDisconnectedError` or a timeout whose `dispatched` is false (the readiness check failed before the call). The job goes back to step 1.

Anything else after the dispatch mark is **`UNKNOWN_OUTCOME`** and is never retried: a timeout after dispatch, the page dying with the call in flight, a result the gateway could not read (`WaMappingError`, which includes a failure of the library's own Node code, or of the page itself, after the message was added to the chat), an error nobody expected. Only an error WhatsApp Web itself gave (`WaOperationError`, which includes a send to a chat that does not exist, or content the library refuses in a channel or status) is a definite `WHATSAPP_ERROR`. The same holds across a restart: if the process dies while a job is marked as dispatched, the next run of that job finds the mark and ends it as `UNKNOWN_OUTCOME` without calling WhatsApp. Before sending such a message again, check the chat or `GET …/messages/:messageId` (`getMessageById`).

A job interrupted by a shutdown while it only waits (not dispatched) goes to the delayed set with the time it had already waited, and the next boot continues it. So that the chat keeps its order, a job that finds an older one delayed makes way (it goes to the delayed set for 1 s; the older job is promoted behind the waiting ones once it is due, so every job looks at the waiting and the delayed list before it goes). The look reads the ids of those jobs and one field of each, the stamp that BullMQ keeps as the job's timestamp, never their data (a backlog of media would otherwise be loaded on every turn). If the job cannot be put aside it is sent anyway: late is better than lost. Two sends accepted at the same moment by different requests may reach Redis in the opposite order of their stamps; the order of simultaneous requests is arbitrary anyway, and the stamp decides it and the older one runs first.

If the worker itself throws (Postgres or Redis failing in the middle of a job), the caller still gets an answer: `INTERNAL` when nothing was dispatched, `UNKNOWN_OUTCOME` when the call may have gone out. The order between jobs rests on a stamp taken when each send is accepted (the clock in milliseconds, forced to grow by at least 1 per call), so two sends in the same millisecond still have an order. A failure of the gateway is not a failure of WhatsApp, so neither the health throttle nor the breaker counts it as bad. A job that has to leave the lane (held by a cold-send rule, or waiting for the session when the gateway stops; a long wait of one chat that cannot be moved is simply waited out in the lane) and cannot be moved to the delayed set after three tries is not failed: it is left where it is, its lock expires and BullMQ queues it again (about a minute later); the later messages of its chat wait for it. Only a job that ends up that way more than five times fails as `INTERNAL`.

**A request that takes too long to prepare is not queued.** The HTTP answer is awaited at most 185 s, so a send must be queued well before that: a media download waits at most 60 s for its turn, and a request that has spent about 168 s (with the default limits) before it could queue ends `503 PREPARATION_TIMEOUT` with `details.queued: false`. A synchronous send (`wait`) waits for its result only as long as the request still has, and answers `202` with the `jobId` after that.

## Admission: limits and Redis down

Before a send is added to the queue the gateway checks its room and its Redis, and refuses it with nothing queued when either fails:

- **Size of the queue.** Two kinds of limit, each for a session and for all the sessions together. **Jobs:** `SEND_QUEUE_MAX_PER_SESSION` sends waiting or running (default 500) and `SEND_QUEUE_MAX_TOTAL` (default 2000). **Bytes:** Redis holds every job with its content, base64 media included (up to about 43 MB each), so the number alone bounds nothing: `SEND_QUEUE_MAX_BYTES_PER_SESSION` (default 128 MiB) and `SEND_QUEUE_MAX_BYTES_TOTAL` (default 256 MiB) bound the data of the sends that wait or run. The per-session byte limit must hold the largest media (`MAX_MEDIA_BYTES` as base64, plus 1 MiB), or the gateway does not start. A send over a limit is `429 SEND_QUEUE_FULL` with `details.scope` (`session` or `global`), `details.measure` (`jobs` or `bytes`), `details.limit` and a `Retry-After` of one send interval (`SEND_MIN_INTERVAL_MS` plus `SEND_JITTER_MS`, at least 1 s). Both figures are read from Redis (the size of each job without loading it), so a restart, a failure or a job that disappears cannot leave them wrong; the sends being added in this process are counted too, so a burst cannot pass a limit together. A send with media is asked about room **before** its file is downloaded; a file whose size is only known afterwards can still be refused then.
- **Media of a send that ended.** A finished job is kept for its answer (an hour when completed, a day when failed), without its file: it is dropped from Redis as soon as the job is recorded as ended, so it takes no memory. Such a job cannot be sent again: a retry by hand in the queue dashboard ends it `INTERNAL`.
- **A Redis with no memory left** (`maxmemory` reached under `noeviction`). The byte budgets keep the sends and the deliveries from filling Redis, but they share it with what has no budget ([webhooks.md](webhooks.md)). A send that Redis refuses to add is `503 QUEUE_UNAVAILABLE` with `details.queued: false`: nothing was queued and the same `Idempotency-Key` may be repeated. A send already accepted does not go out while Redis refuses writes, and does not go out twice. Usually the send policy cannot save its state, so the send waits as for any policy that cannot decide and ends `POLICY_DELAY_EXCEEDED` after `SEND_POLICY_MAX_WAIT_MS`; when only the dispatch mark is refused, only that write is repeated (`SEND_NOT_READY_RETRY_MS` between tries, `QUEUE_UNAVAILABLE` after `SEND_MAX_WAIT_MS`, nothing sent). Redis can also refuse to renew the lock of the job in hand; the stalled check then runs it again, and a job that may already have gone out ends `UNKNOWN_OUTCOME` rather than going out twice. Set `maxmemory` for the host, well above `SEND_QUEUE_MAX_BYTES_TOTAL` plus `WEBHOOK_QUEUE_MAX_BYTES_TOTAL` plus `WEBHOOK_HELD_EVENTS_MAX_BYTES`.
- **Redis.** While the connection to Redis is not ready the answer is `503 QUEUE_UNAVAILABLE` at once (`details.queued: false`, `Retry-After` of `SEND_ENQUEUE_TIMEOUT_MS`). Before, the add waited in the offline queue of the connection and went out when Redis came back, long after the caller got a `504` (after 65 s), so the usual retry sent the message twice. If Redis stops answering while the add is in flight and does not confirm within `SEND_ENQUEUE_TIMEOUT_MS`, the answer is `503 QUEUE_UNAVAILABLE` with `details.queued: "unknown"`: the job may still land. With an `Idempotency-Key` the job is kept and the replay finds it, so it is never queued twice. Without one the gateway abandons the job: if it lands late it is removed, and a worker that takes it first ends it without sending (`message_failed` with `QUEUE_UNAVAILABLE`). Two cases remain where it can still go out, so send with a key and check the chat otherwise: the worker had already started the call to WhatsApp when the time ran out (only the confirmation was late), or the gateway restarted before the job landed (the mark lives in memory). The refusal comes before anything else that needs Redis (resolving a phone number, the send policy), so no request hangs while it is down; `GET …/send-jobs/:jobId` answers the same 503, and a replay of a key that already ended still answers from Postgres. A webhook delivery that cannot be queued because Redis is down fails at once too and goes to `failed` (see [webhooks.md](webhooks.md)).

- **Redis frozen.** A Redis that stops answering with its connections open (a paused container, a host that swaps) still looks ready, so each call has a bound of its own: a send to a phone number or `GET …/numbers/:number` ends `503 QUEUE_UNAVAILABLE` after 2 s without the cache of numbers (nothing was claimed or queued), a send to an id follows the rules above, and `GET …/send-jobs/:jobId` ends the same 503 with `details.queued: "unknown"` after `SEND_ENQUEUE_TIMEOUT_MS`. A command that timed out is not cancelled and runs when Redis answers again; the reads change nothing, and a send is protected by its `Idempotency-Key`. Deleting a session ends within about 45 s (the close of its worker comes first) and answers `504`: the session is gone, and the discard of its queue runs when Redis answers again.
- **Postgres down.** A send that is already queued stays queued: the policy cannot check it, so it waits, and ends `POLICY_DELAY_EXCEEDED` only after `SEND_POLICY_MAX_WAIT_MS`. A webhook delivery waits too (see [webhooks.md](webhooks.md)). An incoming message that arrives meanwhile is published but **not stored**: it is missing from `stored-messages` and from the replay, and the send policy does not see it, so an opt-out keyword in it is not applied until the reconciliation of the next `ready` brings the message back. A webhook list that was never read since the last change cannot be read either, and those webhooks do not get the event.

A replay of an `Idempotency-Key` never reaches the queue, so it is not counted against the limits and is answered even when the queue is full. A key claimed by a request that was refused before the add is given back.

## Results

- **Sync caller** (`wait=true`): `submit` waits up to the time the caller gives (`SEND_SYNC_TIMEOUT_MS` for the API) and returns the outcome. No event is published for it, because the caller already has it.
- **Async or timed-out caller**: the result arrives as `message_sent` or `message_failed` (with the `jobId` and the `idempotencyKey`). The event is published after BullMQ has recorded the job as completed, so a client that reacts to it finds the same answer at `GET …/send-jobs/:jobId`. A crash between the two loses the event, never the result.

## Idempotency

`IdempotentSendService.send` is the entry point for every send that can carry an `Idempotency-Key` (at most 128 characters; the key is scoped to the session). Without a key it queues the send as it is.

- **First use**: the key is claimed in Postgres (`INSERT … ON CONFLICT DO NOTHING`, so two concurrent requests cannot both win) with a hash of the request: chat, content, options and `humanize`, with the keys sorted, so the order of the fields does not matter. The job gets an id that follows from the key, so even a second add would not queue a second message.
- **Same key, same request**: nothing is queued. A finished send answers with the stored outcome (`sent` or `failed`, the same one the first caller got); one still queued or active answers with its `jobId` and no outcome, to be read at `GET …/send-jobs/:jobId` or from `message_sent` / `message_failed`. A replay never waits.
- **Same key, other request**: `422 IDEMPOTENCY_KEY_REUSED`, also after the first send ended.
- **The result is stored when the job ends**, by the send queue, so a replay still gets it after BullMQ has dropped the job (completed jobs are kept one hour, the key 24 hours). A key ends once: a `done` key never turns `failed`.
- **A process that died**: a key still `pending` for 5 minutes with no job in the queue is closed as `failed` with `UNKNOWN_OUTCOME`. It is never sent again; the client checks the chat and uses a new key. A younger `pending` key without a job is taken as a send being queued right now (the replay answers with a `jobId` that may not exist yet).
- **A failed key is final**: even when the failure is certain and nothing was sent (policy refusal, session not ready), the key keeps answering with that failure for 24 hours; the client uses a new key to try again.
- **A send refused before the queue** because the session does not exist releases its key. Any other error while queueing (Redis down, a lost reply) keeps the key `pending`, because the job may be in Redis: the replay finds it, or closes the key as `UNKNOWN_OUTCOME` after the margin above.
- **Limit**: the result is written to Postgres when the job ends. If that write fails and the job is dropped by BullMQ (one hour) before any replay, the key closes as `UNKNOWN_OUTCOME` although the message went out. Nothing is ever resent.
- A row older than 24 hours still counts until the purge runs.
- Keys older than 24 hours are purged by the retention job (step 7.5; until it exists they stay).

## Failure handling

- **Health throttle.** Every outcome goes to `SendPolicyService.recordOutcome`: a WhatsApp error, an `UNKNOWN_OUTCOME` or an ack of -1 counts as bad. When the bad ratio passes `HEALTH_MAX_BAD_RATIO` the budgets are halved for `HEALTH_COOLDOWN_MIN` and `session_error` (`SEND_HEALTH_DEGRADED`) is published.
- **Circuit breaker.** `SEND_BREAKER_THRESHOLD` hard failures in a row pause the queue of that session for `SEND_BREAKER_COOLDOWN_MS` and publish `session_error` (`SEND_BREAKER_OPEN`). A send that works resets the count. The state is in memory: a restart starts with the queue running.
- The accounting around a job (metrics, health, breaker, event) never loses the outcome: if any of it fails, the failure is logged and the result stays in the job.

## What Redis holds

A job keeps the chat id (a phone number), the message text, caption and options, and, once finished, the returned message, for 1 h (completed) or 24 h (failed). Whoever can read that Redis, or sees Bull Board, sees them. A deleted session loses its whole queue; if Redis does not take the discard it is retried, and a session with the same id is not created until it has happened. A gateway that restarts before that leaves the jobs in Redis until such a session is created.

## Metrics

`gw_send_total{result}` (`sent` or the error code), `gw_send_duration_seconds`, `gw_send_queue_depth{session}`, `gw_send_refused_total{reason}` (the sends the queue did not accept: a limit, or Redis; see [metrics.md](metrics.md)).

## Bull Board

With `BULL_BOARD_ENABLED=true` the dashboard is served at `/admin/queues`, with one queue per session (they appear and disappear with the sessions). It is off by default and then the route answers 404.

- **Login:** HTTP Basic, user `admin`, password the value of `ADMIN_API_KEY` from the environment. Admin keys created or revoked through the API do not change it. A browser cannot send `X-API-Key`, which is why this route has its own login.
- **Brute force:** this route does not go through the guards of the API, so it counts failures itself: ten wrong attempts from one client address (the one `TRUST_PROXY_HOPS` resolves, like the rest of the API) in a minute answer `429` for the rest of that minute. A good login does not clear the count.
- **Headers:** the dashboard needs inline scripts and styles, so its responses (and only its responses) carry a relaxed `Content-Security-Policy`, plus `Cache-Control: no-store` because the job data holds message text.
- The dashboard can retry, clean and delete jobs. Treat the admin key accordingly, and keep the flag off in production unless you are looking at something.

## Memory guard

`MEMORY_RESTART_THRESHOLD_MB` (0 = off) is checked by the watchdog on each pass. It adds the memory of the gateway process and of the browser of every session (Chromium and all the processes it started, read with `ps`, which the Docker image gets from `procps`; a browser whose memory cannot be read counts as zero and is logged once). Shared pages are counted per process, so the figure is an upper bound. Above the limit, the **ready session with the biggest browser that is not sending** is restarted through the normal reconnect path (`session_error` code `WATCHDOG_MEMORY`). After one restart the guard waits 10 minutes, so a gateway that is big on its own does not restart session after session. If every ready session is sending, or the gateway process alone is over the limit (a browser restart cannot fix that), nothing is restarted and a warning is logged.

The check that a session is sending asks the queue, which is true from the dispatch mark until the job is accounted for. A send that starts between the check and the restart ends as `UNKNOWN_OUTCOME`, never as a lost or double message.

## A send that the policy holds

Some delays of the send policy are waited out inside the lane: the budgets of the session are shared by every send, and a job that waits in place keeps its turn. A wait that concerns nobody else is moved to the delayed set of BullMQ for the length of the delay, and the worker takes the next job:

- quiet hours (up to a day) and the gap between two new chats (`COLD_SEND_MIN_GAP_MS`), which only apply to cold sends;
- the pacing of one chat (`PER_CHAT_MIN_INTERVAL_MS`, `PER_CHAT_MAX_PER_MINUTE`) when the wait is longer than 5 s. A shorter one stays in the lane, because a job that leaves it comes back behind everything that is waiting. If Redis refuses the move (no memory left, a blip) the job waits in the lane instead.

The time of a delay counts against `SEND_POLICY_MAX_WAIT_MS`, in the lane or out of it. The hold of quiet hours is the exception: it counts neither while it lasts nor afterwards ([ADR 0033](adr/0033-a-long-wait-of-one-chat-leaves-the-send-lane.md)).

The order that matters is the one inside a conversation, so the check "is an older job of mine still queued?" looks at the jobs of the same chat only. Each job is named `send:<chat id>` and the check reads that name from the hash of the job, without loading its data; a job left by an older version (named `send`) counts for every chat. A younger message to a chat steps aside while an older one of the same chat is pending: for a second when the older one is waiting its turn, and until it is due (looking again at least every 30 s) when it is held.

## Callers that wait

When the session is deleted, the callers still waiting for one of its jobs are answered at once with `NOT_FOUND`.


`submit(job, { waitMs })` answers its caller from an in-process waiter. If the caller goes away (an aborted HTTP request) the result is handed to nobody and no event is published; the job's result stays available at `GET …/send-jobs/:jobId`. The messages controller (step 5.5) must therefore answer `202` with the `jobId` when it cannot deliver the result, never drop the connection silently.

## Shutdown

`SendQueueService` closes before the sessions are stopped and before Redis closes. Each worker is asked to stop: a job that is only waiting yields (see above), a job in the middle of a call finishes it (bounded by the call timeout, with a 15 s ceiling after which the worker is closed by force). New sends are refused with `503 SHUTTING_DOWN` from the first stop signal ([architecture](architecture.md)). A call that outlives the 15 s ceiling continues against closed connections: the job stays marked as dispatched and the next boot reports `UNKNOWN_OUTCOME` for it, which is safe (no double send) but may hide a message that was in fact delivered.
