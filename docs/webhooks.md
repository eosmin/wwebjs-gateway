# Webhooks

The routes under `/v1/webhooks` (TDD §6.9 and §6.11). A webhook is a URL the gateway POSTs events to. All the operations need the `webhooks` scope and are the gateway's own: no wwebjs symbol maps to them.

| Operation | Route | Answer |
| --- | --- | --- |
| `webhooks.create` | `POST /v1/webhooks` | `201` with the webhook and its `secret` |
| `webhooks.list` | `GET /v1/webhooks` | `200` with `{ webhooks }` |
| `webhooks.get` | `GET /v1/webhooks/:id` | `200` with the webhook |
| `webhooks.update` | `PATCH /v1/webhooks/:id` | `200` with the webhook |
| `webhooks.delete` | `DELETE /v1/webhooks/:id` | `204`, no body |
| `webhooks.rotateSecret` | `POST /v1/webhooks/:id/rotate-secret` | `200` with the webhook and the new `secret` |
| `webhooks.resume` | `POST /v1/webhooks/:id/resume` | `200` with the webhook, no longer [paused](#a-webhook-that-keeps-failing-is-paused) |
| `webhooks.test` | `POST /v1/webhooks/:id/test` | `202` with the pending delivery of a `ping` |
| `webhooks.listDeliveries` | `GET /v1/webhooks/:id/deliveries` | `200` with `{ items, nextCursor }` |
| `webhooks.retryDelivery` | `POST /v1/webhooks/:id/deliveries/:deliveryId/retry` | `202` with the delivery |
| `webhooks.retryFailed` | `POST /v1/webhooks/:id/deliveries/retry-failed` | `200` with `{ retried, more }` |

## Who reaches what

An admin key (the bootstrap key, or a database key without a session) reaches every webhook. A session key reaches the webhooks of its own session and nothing else: it cannot create one for another session or for every session, it does not see them in the list, and the ones it asks for by id answer `403 FORBIDDEN`. Everything under a webhook (its secret, its deliveries) follows the webhook.

**The `webhooks` scope is the right to receive the events of the session.** Creating a webhook is subscribing, so a key with that scope can have every event of its session posted to a URL of its choosing: messages, their media, and the raw data when the webhook asks for it (`includeRaw`). It does not need the `read` or `events` scope for that. This is intended: give the scope only to a consumer that may read the conversations of that session. A webhook that does not exist is `404 NOT_FOUND`.

## A webhook

`{ id, sessionId, url, events, enabled, mediaMode, includeRaw, createdAt, paused }`. `paused` is `null` unless the [circuit breaker](#a-webhook-that-keeps-failing-is-paused) holds the webhook.

- `sessionId`: the session whose events are delivered. `null` is the events of every session, which only an admin key can create. The session of a webhook never changes: delete it and create another.
- `url`: `http` or `https` on a public host. The address check runs when the webhook is created or changed, and again before every delivery, so a name that later resolves to a private address stops working. Targets on a private network (such as `http://bot:3000`) need `WEBHOOK_PRIVATE_HOST_ALLOWLIST`. `ALLOW_PRIVATE_WEBHOOK_TARGETS` lets private and loopback targets through for development; the gateway refuses to start with it on when `NODE_ENV=production`, and the cloud metadata and link-local addresses (`169.254.0.0/16`, `fe80::/10`, Alibaba's `100.100.100.200`, `fd00:ec2::254`, `fd00:ec2::23`, `fd20:ce::254`, `fd00:c1::a9fe:a9fe`, `192.0.0.192`, `fd00:42::42`) stay blocked even when it is on; the name of the URL must still resolve ([config](config-reference.md)).
- **What a refusal says.** A URL whose host does not resolve, resolves to a private or reserved address, or to a metadata or unspecified one (`0.0.0.0`, `::`) is refused with the same words, `The URL is not allowed: the host does not resolve to a public address`, in the answer of the route and in the `lastError` of a delivery. A key of a session reads both, and telling the cases apart would let it map the internal DNS. The reason is in the log of the server (without the URL). `ALLOW_PRIVATE_WEBHOOK_TARGETS` never opens those addresses, and the allowlist never opens the metadata ones (`169.254.0.0/16`, `100.100.100.200`, `fd00:ec2::254`, `fd00:ec2::23`, `fd20:ce::254`, `fd00:c1::a9fe:a9fe`, `192.0.0.192`, `fd00:42::42`).
- **Who can reach what the allowlist opens.** `WEBHOOK_PRIVATE_HOST_ALLOWLIST` is one list for the whole gateway, not one per key or per session: every key with the `webhooks` scope can create a webhook to any host on it, with any path and port, and `POST /v1/webhooks/:id/test` then sends it a signed `ping` and shows the HTTP status (or the kind of connection failure) in the list of deliveries. A host on the list is therefore readable by status and probeable by port for all of those keys, and the list should name only the receivers that are meant to be reached. A webhook accepts `WEBHOOK_TEST_MAX_PER_MINUTE` test pings a minute (`429 RATE_LIMITED`, with `Retry-After`) so the test cannot be used as a stream of requests. Media URLs of a send do not use this list: they have `MEDIA_PRIVATE_HOST_ALLOWLIST`, empty by default ([messages](messages.md)).
- **How the request leaves.** Every delivery, and every media download by URL, opens a connection of its own to the address that was just checked. It never reuses a socket and never goes through the proxy of the environment (`HTTP_PROXY`, `HTTPS_PROXY`, `NODE_USE_ENV_PROXY`), so the gateway needs direct egress.
- **How wide the allowlists may be.** In production an entry is at least `/8` (IPv4) or `/7` (IPv6), such as `10.0.0.0/8` or `fc00::/7`. An IPv6 entry opens IPv4 addresses only when it is written inside `::ffff:0:0/96`.
- **Use `https://`.** Over `http://` anyone on the path can read the event. `X-Gateway-Signature-V2` lets the receiver refuse a request whose `X-Gateway-Event`, `Delivery` or `Seq` were changed (the first signature does not cover them, see *What a delivery looks like*), but it hides nothing. `http://` is for a private network you trust.
- **Limit.** A session can have `WEBHOOKS_MAX_PER_SESSION` webhooks (20 by default), and the webhooks of every session (`sessionId: null`) count as one more group with the same limit. Each webhook is a job in Redis for every event of its session, so this bounds that memory. Creating one more answers `409 MAX_WEBHOOKS_REACHED`; the disabled ones count.  The count and the insert are one step per session, so a burst of creations cannot pass the limit (the gateway is a single instance).
- `events`: the event names delivered ([events](events.md)), or `["*"]` for every event **except `qr` and `code`**. It defaults to `["*"]`; a `*` among other names replaces them. A QR code and a pairing code let whoever receives them link a device to the WhatsApp account, so they are delivered only to a webhook that names them (`["qr"]`, `["code"]`), and only a key with the `manage` scope can create or change a webhook that does: with `webhooks` alone the route answers `403 INSUFFICIENT_SCOPE` (`details.scope: "manage"`), and so does any change (even of its URL) or secret rotation of a webhook that already names them. The check is made on the webhook as it is when the change is written: if another request changed it in between, the check is made again, and `409 WEBHOOK_CHANGED` is the answer when it keeps changing (read it and retry). A webhook with `*` that received them before this rule stops receiving them; a webhook that already named them keeps receiving them (review them: `GET /v1/webhooks`). Their stored copy is always `[Redacted]`.
- `enabled`: a disabled webhook receives nothing. It defaults to `true`.
- `mediaMode`: `none` (no `media` block), `reference` (the type, name, size and a download URL, the default) or `inline` (the same plus the bytes in base64, up to `WEBHOOK_INLINE_MEDIA_MAX_BYTES`). See *Media* below.
- `includeRaw`: whether message events carry the sanitized raw data. `null`, the default, follows `INCLUDE_RAW`. `true` is refused with `400 VALIDATION_ERROR` while `INCLUDE_RAW` is off, because the gateway then attaches no raw data to any message and the webhook would never get it; `false` and `null` are always accepted. If `INCLUDE_RAW` is turned off later, a webhook that already has `true` simply receives no `raw`.

Every change takes effect on the next event. The gateway keeps the list of enabled webhooks per session in memory and drops it on every write.

## The secret

The secret (`whsec_…`) signs the deliveries. It is in the answer of `webhooks.create` and `webhooks.rotateSecret` and nowhere else: the gateway returns it once and no read gives it back, so keep it when you get it.

**Rotating the secret takes effect at once, also for the deliveries that are waiting for a retry.** The signature of a delivery is made with the secret the webhook has at each attempt, not the one it had when the event happened. After a rotation a receiver that still checks with the old secret rejects the next attempt of everything that was queued, and those attempts count against `WEBHOOK_MAX_ATTEMPTS`. Rotate when the receiver can accept the new secret straight away, or be ready to run `retry-failed` once it does. The same holds for the URL: a change of `url` applies to the queued deliveries on their next attempt.

## Testing a webhook

`POST /v1/webhooks/:id/test` queues a `ping` event to the webhook through the same path as the real events (signature, address check, retries) and answers the pending delivery. Follow it with `GET …/deliveries`. A ping is a delivery like any other: it shows in the list, and when it fails it can be retried.

- A webhook of one session sends the ping as that session. A webhook of every session needs `{ "sessionId": "…" }` in the body to say which one, and the session must exist.
- The ping has `data: {}` and `seq: 0`. Real events start at `seq` 1, so a ping is never taken for one, and a receiver that drops what it has already seen does not drop a real event because of it. It is not part of the sequence of the session: do not use it to detect gaps.
- A disabled webhook can be tested, so a receiver can be checked before it is turned on. The ping reaches the receiver only through the processor, as any delivery; the address check runs on it too.

## From event to delivery

Every event of every session goes through the dispatcher. For each **enabled** webhook of that session (or of every session) whose `events` has the event name or `*` (`*` is never `qr` or `code`), it stores one delivery (`pending`) and queues one job. A webhook that does not want the event costs nothing, and the `ping` of a test never passes here: it is created by the route.

- **What each webhook receives.** The event is shaped per webhook, on a copy, so the Socket.IO stream and the other webhooks see their own:
  - `raw` stays on a message only when `includeRaw` is `true`, or `null` and `INCLUDE_RAW` is on. A webhook cannot ask for more than the event has: with `INCLUDE_RAW` off the gateway attaches no `raw` at all (which is why `includeRaw: true` is refused then).
  - `mediaMode: none` removes `media`; `reference` keeps `media` without `base64`; `inline` adds the bytes (see *Media*).
  - These apply to the messages of `message`, `message_create`, `message_ack`, `message_edit`, `message_revoke_everyone`, `message_revoke_me`, `message_ciphertext`, `message_ciphertext_failed`, `media_uploaded`, `message_sent`, `contact_changed`, the `lastMessage` of the chat in `unread_count`, `chat_removed` and `chat_archived`, and every message of a `message_batch`.
- **What is stored.** The job in Redis carries the event as the receiver gets it. The row in `webhook_deliveries` (what a manual retry sends again) carries a redacted copy: the text of a `qr` and the pairing `code` become `[Redacted]`, and inline `base64` is dropped. The job of a webhook in `inline` mode carries the file in base64 while it waits or runs; once it ends (delivered, dropped or given up) the file is removed from it, and a job of such a webhook that failed is kept one hour, not a day (the others: a day; a `qr` or `code`: five minutes). A manual retry sends the stored copy, which has no file, so it is not affected. Because of that, **a delivery of a `qr` or a `code` cannot be retried by hand**: the stored copy has no credential left to send, and both expire within a minute anyway. `retry` answers `400 VALIDATION_ERROR` for them and `retry-failed` leaves them where they are. The automatic retries of a fresh delivery are not affected: the job carries the real value.
- **Failures never lose an event silently, and never stop another webhook.**
  - If the list of webhooks cannot be read (the database is down, or does not answer within 3 seconds, and the list is not in memory: after a start, or after any write to a webhook), the whole event is **held** in Redis (queue `webhook-held-events`) and counted as `result="held"`. Held events are taken one at a time, oldest first; while the list cannot be read, for whatever reason, one read every 5 seconds is tried and no attempt is spent. Once the list can be read, each enabled webhook that wants the event gets its delivery, with a delivery id made from the event and the webhook, so a run that repeats (a crash, a failed enqueue) makes no second job while the first one is kept. At-least-once still applies: drop repeats by `X-Gateway-Delivery`. It goes to the enabled webhooks that **already existed when it happened** (one created during the outage, or by a session created again under the same id, does not get it), and an event published right after the database returns can arrive before older held ones: order by `seq`. At most `WEBHOOK_HELD_EVENTS_MAX` events wait (20000), and their data may take at most `WEBHOOK_HELD_EVENTS_MAX_BYTES` (128 MiB), the failed ones that are still kept included. A byte limit under 256 KiB, too small for a large event, is accepted but logs a warning at start. Lost, counted as `result="not_queued"` and logged: an event over either limit (there is no lighter form of a held event: it has no row and no other copy), an event Redis does not take, a `qr` or `code` (a credential that dies within a minute is not kept), and an event whose deliveries still cannot be queued after `WEBHOOK_MAX_ATTEMPTS` (kept up to a day in the failed set, at most 1000). A held media event released before its session is ready again (after a restart) reaches `inline` webhooks with the `downloadUrl` and no file.
  - If the row cannot be stored (the database is down), the job is queued all the same: a receiver must not miss an event because the log is down. That delivery has no row, so it is not in the list and nothing records its attempts. It is counted as `gw_webhook_deliveries_total{result="unlogged"}`.
  - If the job cannot be queued (Redis is down), the row goes to `failed` with `lastError: "The delivery could not be queued"`, so it shows among the dead letters and `retry` / `retry-failed` send it from the stored copy. It is counted as `result="not_queued"`. When Redis only failed to confirm the add in time and the row exists, a job that lands late is abandoned (removed, or dropped by the processor without a request), so it is the retry of the dead letter that delivers it; a delivery that has no row keeps its late job, the only copy of the event. The mark lives in memory: after a restart a late job is sent, and the receiver drops the repeat by `X-Gateway-Delivery`. If neither the row nor the job could be made, the event is lost for that webhook and only the error log (event, session and `seq`, never the payload) says so.
  - If the [byte budget of the queue](#redis-for-the-queues) has no room for the job, it is queued **without the file** (the receiver gets the `downloadUrl`; `result="file_left_out"`). If it does not fit even so, the row goes to `failed` with `lastError: "The delivery queue had no room for it; retry the delivery once the queue drains"` (`result="not_queued"`), a held event included, and `retry` / `retry-failed` send it from the stored copy. A delivery that has no row is always queued, without its file. A `ping`, a `qr` and a `code` are never held back.
- **A webhook that never answers does not delay the others** while the stuck webhooks together leave a slot free. Each request of a delivery is held until the receiver answers or `WEBHOOK_TIMEOUT_MS` passes, so a receiver that holds every request could take all the slots of the worker (`WEBHOOK_WORKER_CONCURRENCY`). `WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK` (default 4) caps the deliveries of one webhook in flight: the next one goes back to the queue for about half a second to a second (longer, up to 16 seconds, once it has been sent back more than 8 times), with no request and without counting as an attempt, and the other webhooks keep their slots. Set it below `WEBHOOK_WORKER_CONCURRENCY`, or it limits nothing (the gateway logs a warning at start when it is not below). The cap also bounds one healthy webhook in a burst (the excess waits that half second to a second even with idle slots), and with the defaults (4 of 10) three webhooks that never answer take every slot. The count is per process, which is right for the single instance the gateway is. A webhook that keeps failing is [paused](#a-webhook-that-keeps-failing-is-paused); the dead letters stay for `retry-failed` once the receiver is back (a storm of 500s or of timeouts loses nothing, and the receiver drops the repeats by `X-Gateway-Delivery`).
- **While Postgres is down a delivery waits.** The processor reads the webhook before each attempt; when the database cannot be reached the job goes back to the queue for 5 to 10 seconds, with no request and without counting as an attempt, until the database answers. A `qr` or `code` older than 5 minutes is given up instead. A frozen database (open connections, no answer) counts as unreachable once a query has waited `DATABASE_QUERY_TIMEOUT_MS`.
- **`retry` and `retry-failed` with no room in the queue** answer `503 QUEUE_UNAVAILABLE` too, with `details.queued: false`; the delivery stays a dead letter. `test` is never refused for room.
- **`test`, `retry` and `retry-failed` while Redis is down** answer `503 QUEUE_UNAVAILABLE` with `Retry-After` (see [errors](errors.md)); the delivery stays a dead letter and the call can be repeated once Redis is back. `details.queued` is `"unknown"` when Redis did not confirm the job in time (a job that lands later is abandoned, as above): it may still be sent. `retry-failed` that loses Redis after queuing some answers `200` with the number queued and `more: true`.
- **A crash between the row and the job** (the process stops after the row is stored and before the job is queued) leaves a `pending` row with nothing to run it. The sweep described under *Retention and stale deliveries* sends it to `failed` within about 40 minutes, where `retry` can pick it up; `retry` only takes `failed` deliveries.
- **Order.** Deliveries are stored and queued as the events arrive, but each retries on its own, so the receiver orders by `seq` (see above).

## Media

A message that carries a file has `data.media = { mimetype, filename?, size?, downloadUrl }`, taken from what WhatsApp Web holds of it, without downloading anything. `filename` and `size` are left out when WhatsApp Web does not know them. `downloadUrl` is the `messages.media` route of the gateway on `PUBLIC_BASE_URL`; it needs an API key with the `read` scope, as every route does. A message whose raw data names no type has no `media` block (its `hasMedia` still says there is a file). The block is on the message of every event that carries messages, and in the Socket.IO stream too.

`mediaMode: inline` adds `media.base64` on the events that bring a **new** message (`message`, and every message of a `message_batch`). The gateway downloads the file once for the event, however many webhooks take it, and only when:

- some webhook of the event is in `inline` mode;
- the `size` on the message is known and at most `WEBHOOK_INLINE_MEDIA_MAX_BYTES`. A file of unknown size is not downloaded to find out, and a file that turns out larger than it said is not inlined either (a message without `size` therefore always goes by reference);
- it is among the first 10 files of the event. A burst of large files must not fill the memory of the process, so a `message_batch` with more media than that sends the rest by reference.

Only the webhooks in `inline` mode wait for the download; the others are delivered at once. The `downloadUrl` is built when the message arrives, from `PUBLIC_BASE_URL` at that moment: a message stored or retried after the address of the gateway changed keeps the old one.

Every other case, a download that fails, a file WhatsApp no longer has, a session that is no longer ready, is not an error: the event is delivered with the `downloadUrl` and no `base64`. Acks, edits, revocations and the other events that repeat an old message never download anything.

**A retry by hand of an `inline` delivery sends the stored copy, which has no `base64`** (the table never keeps the bytes). The receiver gets the `downloadUrl` and fetches the file from it. The automatic retries of a fresh delivery are not affected: the job carries the bytes. The gateway does not download the file again for a retry because the session may be gone, the file may no longer be there, and a retry made days later would then send a different answer than the event had.

## Deliveries and dead letters

Every event sent to a webhook is a delivery: `{ id, webhookId, sessionId, event, seq, status, attempts, lastStatusCode, lastError, createdAt, deliveredAt }`. The event itself stays in the gateway and is not returned, because it can be a message.

| `status` | Meaning |
| --- | --- |
| `pending` | Waiting for an attempt or for the next retry. |
| `success` | The receiver answered with a `2xx`. Final. |
| `failed` | Every attempt failed. A dead letter. |

`GET /v1/webhooks/:id/deliveries` lists newest first. `?status=failed` lists the dead letters. It pages with `limit` (1 to 200, default 50) and `cursor`: pass the `nextCursor` of a page to get the next one; `nextCursor` is `null` on the last page. A cursor the gateway did not issue is `400 VALIDATION_ERROR`.

### Retrying

- `POST …/deliveries/:deliveryId/retry` puts one dead letter back in the queue and answers it as `pending`. **Only a `failed` delivery can be retried**: one that succeeded is never sent twice, and one that is still pending is already on its way. Both, and a delivery of another webhook, are `404 NOT_FOUND`; a `qr` or `code` is `400` (see above). The attempts already made stay counted.
- `POST …/deliveries/retry-failed` does it for the dead letters of the webhook, at most 500 per call. `retried` is how many went back and `more` tells there are others; call again to take them. A dead letter whose stored event cannot be read is skipped and logged. Two calls at the same time queue each delivery once.
- A retry sends the stored copy of the event, with the current URL and secret. Retries reach the receiver in no particular order, so a late retry can arrive after a newer event: **the receiver orders by `seq`** (per session).
- When the queue (Redis) cannot take the job, the call fails and the delivery goes to `failed` again, with `lastError` saying so, instead of staying `pending` with nothing to run it.

## A webhook that keeps failing is paused

After `WEBHOOK_BREAKER_THRESHOLD` failed attempts in a row (default 20; `0` never pauses) the circuit breaker pauses the webhook. Any success in between starts the count again.

While it is paused:

- Its deliveries **wait in the queue**: no request is made, no attempt is spent, and their rows stay `pending`. New events are queued as always.
- Once every `WEBHOOK_BREAKER_COOLDOWN_MS` (default one minute) one delivery tries the webhook. If it succeeds the pause ends; if it fails it spends that attempt and the pause goes on.
- A delivery that was queued more than `WEBHOOK_BREAKER_MAX_HOLD_MS` ago (default one hour) goes to the **dead letters**, saying the webhook was paused, so a receiver that stays down cannot fill Redis. `retry-failed` sends it. A delivery whose row could not be stored has no dead letter to go to and stays in the queue.
- A `qr` or `code` that waited past five minutes is not sent: it goes to the dead letters, as during a database outage.
- If Redis refuses to take a delivery back, the delivery spends an attempt, as with any deferral; one without a row can run out of them that way.

The pause shows as `paused` in the webhook (`since`, `consecutiveFailures`, `nextAttemptAt`), as one warning in the log and in `gw_webhook_pauses_total` (alert `GatewayWebhookPaused`).

It ends when a delivery or a `test` ping succeeds (a ping is never held), with `POST /v1/webhooks/:id/resume`, or when the webhook is changed or its secret rotated. After a resume the held deliveries go out as their waits end, within about a minute and a quarter with the default pause; one that failed an attempt waits its retry backoff first (about 21 minutes at most with the defaults). The ones already in the dead letters need `retry-failed`; call it after the webhook answers, since a delivery queued while it is paused waits like the rest.

The pause lives in the memory of the process: a restart tries every webhook again.

## What a delivery looks like

The envelope of [events](events.md) is the body of the POST, as JSON. The request carries:

| Header | Value |
| --- | --- |
| `Content-Type` | `application/json` |
| `User-Agent` | `wwebjs-gateway/<version>` |
| `X-Gateway-Event` | The event name, such as `message` or `ping`. |
| `X-Gateway-Delivery` | The id of the delivery. **The same on every attempt**, so it is the key to drop a repeat. |
| `X-Gateway-Seq` | The `seq` of the event in its session (`0` for a `ping`). |
| `X-Gateway-Timestamp` | Unix seconds when **this attempt** was made. |
| `X-Gateway-Signature` | `sha256=<hex>`: the HMAC-SHA256, with the secret of the webhook, of `${timestamp}.${rawBody}`. |
| `X-Gateway-Signature-V2` | `sha256=<hex>`: the same HMAC over the headers above and the body. **Verify this one.** |

The text of the second signature is six parts joined by a line feed (`\n`): the word `v2`, then the values of `X-Gateway-Timestamp`, `X-Gateway-Delivery`, `X-Gateway-Event` and `X-Gateway-Seq` exactly as received, then the body. `rawBody` is the exact text of the request body, byte for byte. Verify before parsing, over the raw bytes, and compare in constant time:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function verify(secret, headers, rawBody, toleranceSeconds = 300) {
  const timestamp = Number(headers['x-gateway-timestamp'])
  if (!Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false
  const signed = [
    'v2',
    headers['x-gateway-timestamp'],
    headers['x-gateway-delivery'],
    headers['x-gateway-event'],
    headers['x-gateway-seq'],
    rawBody
  ].join('\n')
  const expected = createHmac('sha256', secret).update(signed).digest()
  const given = Buffer.from((headers['x-gateway-signature-v2'] ?? '').replace(/^sha256=/, ''), 'hex')
  return given.length === expected.length && timingSafeEqual(given, expected)
}
```

Reference vectors, with secret `whsec_vector`, timestamp `1767225600` and body `{"id":"evt_1","seq":7}`:

- `X-Gateway-Signature-V2`, with delivery `d_1`, event `message` and seq `7`: `sha256=dae489953a22166efc78e5b8977f2a94b2c498827e373f2d45d486ef6e00eeed`.
- `X-Gateway-Signature`: `sha256=4e7cd92215110c8a5c9eaefa53663c809c974cb2a6ebebc753d9acc29a849b32`.

**Moving from the first signature.** `X-Gateway-Signature` is sent as before, so a receiver that checks it keeps working, without protection for the three headers it does not cover. Change the receiver to require `X-Gateway-Signature-V2` and to ignore the first one: a receiver that falls back to the first when the second is missing can be talked into it by removing the header.

### What counts as delivered, and what is tried again

- A **`2xx`** answer is a success and the delivery is final (`success`); the body of the answer is never read.
- **Anything else is a failed attempt and is tried again**: another status (a `4xx` too, since a receiver that answers `404` while it is being deployed recovers by itself), a redirect (it is **not followed**: its status is the result), a timeout (`WEBHOOK_TIMEOUT_MS`, counted from the connection; resolving the name has its own limit of 5 s), a connection that fails, or an address the check refuses.
- Attempts back off exponentially from `WEBHOOK_BACKOFF_MS`, up to `WEBHOOK_MAX_ATTEMPTS` (a [paused webhook](#a-webhook-that-keeps-failing-is-paused) spends none while it waits). The last failure makes the delivery `failed`, a dead letter that `retry` / `retry-failed` can send again. Each attempt updates `attempts`, `lastStatusCode` (`null` when nothing answered) and `lastError`, which says only what kind of failure it was (`The receiver answered 503`, `The receiver did not answer in 10000 ms`, `The connection failed (ECONNREFUSED)`, `The URL is not allowed: …`), never the URL.
- **The address check runs again on every attempt**, and the socket connects only to the addresses it approved: a name that resolves to a private address after the check (DNS rebinding) leads nowhere. The same goes for a `url` that was changed while the delivery waited.

### Before each attempt

Every attempt reads the webhook again, so what it finds is what applies:

- **Deleted webhook**: the job is dropped as done (the deliveries go with the webhook).
- **Disabled webhook**: an event is not sent. Its delivery goes to `failed` with `lastError: "The webhook is disabled"`, so `retry-failed` sends it after the webhook is enabled again. A `ping` is the exception, so a receiver can be checked before it is turned on.
- **Delivery already `success`**: not sent a second time.
- **Delivery without a row** (it could not be stored, see above): sent all the same, and nothing records its attempts.
- **Rotated secret / changed URL**: used as they are now (see *The secret*).
- **Changed `mediaMode` / `includeRaw`** (or `INCLUDE_RAW`, `WEBHOOK_INLINE_MEDIA_MAX_BYTES`): applied again to what is queued and to a retry by hand, so `raw`, the `media` block and its `base64` that the webhook no longer takes are not sent. It only takes away: what was left out when the event was dispatched is not added back. A request already on its way is not changed. The queued job and the stored row keep what they were made with until they are purged, except the file of an `inline` job, which leaves Redis when the job ends.
- **Event the webhook no longer names** (its `events` changed while the delivery waited): not sent. The delivery goes to `failed` with `lastError: "The webhook no longer receives this event"`, so `retry-failed` sends it once the webhook names it again. A `ping` is always sent. This also keeps a queued `qr` or `code` from a URL set after the webhook stopped naming them.

### A reference receiver

`tests/helpers/webhook-receiver.ts` is a receiver written from this page, not from the code of the gateway; the integration suite (`tests/integration/webhooks.integration.spec.ts`) proves that what the gateway sends is accepted by it. It does three things, and a receiver of your own should too:

1. **Verify before trusting**: `X-Gateway-Signature-V2` over the headers and the raw bytes, compared in constant time, and a timestamp within 5 minutes of the clock (a captured request cannot be replayed later). Answer `401` otherwise.
2. **Tolerate repeats**: remember the `X-Gateway-Delivery` of what it handled; a repeat is answered `200` again and not handled twice (answering an error would only make the gateway send it once more).
3. **Order by `seq`, per session**, holding an event until the ones before it have arrived, because retries reach the receiver in no particular order:

```js
// `held`: Map<seq, event> of the session; `next`: the seq it waits for
function accept(session, event) {
  if (event.seq === 0) return [event]            // a ping is not part of the sequence
  if (event.seq < session.next) return []        // already handed over
  session.held.set(event.seq, event)
  const ready = []
  while (session.held.has(session.next)) {
    ready.push(session.held.get(session.next))
    session.held.delete(session.next)
    session.next += 1
  }
  return ready
}
```

Waiting for the event before only works when the webhook receives **every** event (`events: ["*"]`). With a filter the `seq` of the events it did not ask for never arrive, and a receiver that waited for them would wait for ever: such a receiver drops repeats and orders by `seq` over a short window of its own instead. A receiver created while the session is running has no exact first `seq` to start from: the deliveries of a burst reach it in any order, so the first to arrive can be the second, and the one before it would then be dropped as already handed over if the start were taken from it. Start from a `seq` you are sure of (for example the lowest one seen after a short wait) and expect an earlier event to arrive late; the repeats are told by `X-Gateway-Delivery`, not by the `seq`.

**A receiver that waits for the next `seq` needs a limit on that wait.** Within one run of a session the numbers are consecutive, and a stop and start of the session goes on where it was, but some are never delivered: after a crash or a kill of the gateway up to 100 numbers are skipped, and an event whose deliveries failed for good stays a dead letter until somebody retries it. When the missing number has not arrived after a window of your own (longer than the retries you want to wait for), go on from the lowest `seq` you hold. A session that is **deleted** and created again under the same id starts at `1`: forget the expected `seq` of that session when you delete it, or whatever is below the old number is dropped as already handed over. This is final: the gateway sends no marker for either case.

### Repeats

Delivery is **at least once**, so the receiver must deduplicate: keep the `X-Gateway-Delivery` (or the `id` of the event in the body) of what you already handled, and drop a repeat. If the gateway stops after your receiver answered and before it wrote the result, the delivery is sent again. A result that cannot be written while the gateway keeps running does not repeat it (see *Stale `pending` deliveries*), unless the job has aged out of the queue before the sweep reads it. Keep the `X-Gateway-Delivery` of what you already handled and ignore a repeat; order by `seq` as said above.

## Retention and stale deliveries

The gateway deletes on a schedule (`RetentionService`, a BullMQ job scheduler, so a restart does not skip or double a run):

| What | Deleted when | Schedule |
| --- | --- | --- |
| Webhook deliveries (the rows, not the receivers' copies) | older than `DELIVERY_RETENTION_DAYS` (14) | daily at 03:00, server time |
| Stored messages | older than `MESSAGE_RETENTION_DAYS` (30); an incoming message never published is kept | same run |
| Idempotency keys of sends | older than 24 hours | same run |
| Revoked inbound hooks | revoked longer ago than `DELIVERY_RETENTION_DAYS` (14); one that was never revoked is kept | same run |

Each purge runs even when another fails, and a failed run is tried again (3 attempts, a minute apart, growing). Each purge deletes in batches of 1000 rows, one short statement each, so a large table never needs a statement longer than the query bound (`DATABASE_QUERY_TIMEOUT_MS`); what a run deleted before it failed stays deleted, and the next attempt goes on from there.

**Stale `pending` deliveries.** A delivery is `pending` while a job will still try it. A second job, every 10 minutes, looks at the `pending` rows older than 2 minutes and asks the queue about each one. Age alone never decides: a row whose job is waiting for its next retry is left alone however old it is. A row whose job already finished is settled at once; a row with **no job at all** is settled only once it is older than 30 minutes.

When an attempt ends the job, the processor returns one word, which BullMQ keeps with the finished job: `delivered` (the receiver answered `2xx`) or `dropped` (the job ended without an attempt: the webhook was deleted or belongs to another, the delivery was already `success`, the webhook is disabled or no longer names the event, the event was stored without its credential, a `qr` or `code` expired while it waited, or a paused webhook held the delivery too long or its row was already a dead letter). It is only that word: never the URL, the secret, the signature or the payload.

| What the queue holds for the row | What the sweep does |
| --- | --- |
| a job that will still run (waiting, active, delayed) | nothing |
| a job that finished and returned `delivered` | `success` (the status code is not known, so `lastStatusCode` is `null`; `deliveredAt` is when the sweep noticed; the attempt is counted) |
| a job that finished and returned `dropped`, or whose result cannot be read | `failed`, `lastError: "The delivery job finished but its outcome was not recorded; the receiver may already have the event"` |
| a job the queue gave up on | `failed`, `lastError: "The queue gave up on the delivery job and its outcome was not recorded; the receiver may already have the event"` |
| no job at all | `failed`, `lastError: "The delivery has no job in the queue, so nothing will send it (it may never have been queued)"` |

Only a row that is still `pending` changes: the sweep never overwrites a `failed` or a `success` row, and it leaves alone a row that a manual `retry` is putting back in the queue.

A row is left `pending` after its attempt when the result could not be written. The processor writes it up to 6 times in all, pausing up to 100 ms and then twice as long each time (about 3 s of pauses at most, and no new try after 10 s; three tries at most once the gateway is shutting down), after an error of the database that waiting can cure (the connection dropped, the pool timed out). A connection that drops with the outcome unknown is written again too, without counting the attempt twice: a delivered row never changes again, and a failure is written only while the row still has the number of attempts it had before. The one exception is a failure of a delivery whose row could not be read first: it is written again only when the first write was certainly not made. A write that keeps failing does not make the job run again; the sweep settles the row with the word the job kept, or sends it to the dead letters when the job gave up, within about 12 minutes of the job ending (later if the database is still down, or with a backlog of pending deliveries longer than one run walks, see below). `attempts` can then be one short. A row with no job at all is a crash between storing the row and queueing the job: the receiver never got the event.

A walk goes over the pending rows from the oldest. One run covers at most 100 000 of them, with at most 20 reads of the queue (10 000 to 20 000 rows that are not known to be alive); a run that stops at one of those limits is gone on with by the next, which starts where it stopped. A walk covers the rows that were stale when it began, so it ends however fast new ones arrive, and the run that ends it starts the next walk at the oldest. The position is in memory: after a restart, or two failed runs from one position, the walk starts at the oldest. The rows in doubt are gathered, a page (500) or more, and the queue is read once for them. With a backlog of many runs a row is looked at less often than every 10 minutes: past about 600 000 pending rows the word of a finished job can expire before the walk comes back to it.

The sweep reads the ids of the jobs, each group of states in one call so that a job that moves meanwhile is not missed, and, of a finished one, a single field (the word it returned); it never loads the event of a job, which can carry a file. A job queued before the id named its delivery is not seen and counts as no job. That is the case once, when this version is deployed over a queue that still holds jobs: a `pending` row whose old job is still waiting 30 minutes later goes to `failed`, and when that job runs its result is recorded over the row. A failure to read a result aborts the run (the next one is 10 minutes later) instead of guessing.

**The limit.** BullMQ keeps a finished job (and the word it returned) for an hour, and five minutes for a `qr` or `code` event, so the recovery rarely applies to those (they cannot be sent again anyway). Once that hour has passed a row that is still `pending` cannot be told from a lost job and goes to `failed` with the "no job" reason, so **sending it again by hand (`retry`, `retry-failed`) can repeat an event the receiver already has**. Drop the repeat by `X-Gateway-Delivery`, which is the id of the delivery and does not change. The sweep runs every 10 minutes and settles a finished job once its row is 2 minutes old, so a delivered job is normally read well inside its hour; it is missed when the application was down for the better part of an hour.

Each row the sweep sends to the dead letters counts as `gw_webhook_deliveries_total{result="swept"}` and is logged as one warning per run, so an alert on that counter tells that deliveries are losing their jobs. A row it marks delivered is logged as a warning of its own (it means the database refused writes for a while), and is not counted as swept. If the job was only hidden from the sweep while it moved between states, nothing is lost: when it runs it records its result over the `failed` row.

## Inbound hooks

An inbound hook is the other direction: a secret URL that lets another system **send** a message through a session, with no API key (TDD §6.10). A chatbot platform, a form or a script that cannot hold a key calls the URL and the message goes out like any other send.

| Operation | Route | Scope | Answer |
| --- | --- | --- | --- |
| `inboundHooks.create` | `POST /v1/sessions/:sessionId/inbound-hooks` `{ name }` | `webhooks` | `201` with the hook and its `url` |
| `inboundHooks.list` | `GET /v1/sessions/:sessionId/inbound-hooks` | `webhooks` | `200` with `{ hooks }` |
| `inboundHooks.revoke` | `DELETE /v1/sessions/:sessionId/inbound-hooks/:hookId` | `webhooks` | `200` with the hook and its `revokedAt` |
| `inboundHooks.send` | `POST /v1/hooks/inbound/:token` | none (the token) | `201` with the message, `202` with the job |

The first three are the management routes. They need a key with the `webhooks` scope that reaches the session (a session key reaches its own session only, an admin key any). They are not socket commands. The fourth is the only route of the gateway that is public to the API key guard besides the probes: the token in its path is the credential. It is documented with the scope `send`, the scope a key would need for the same send.

**The URL is shown once.** `create` answers `{ id, sessionId, name, createdAt, revokedAt, url }`, and the token (32 random bytes in base64url) is inside `url`, built from `PUBLIC_BASE_URL`. Only its sha256 is stored, so neither `list` nor anything else can show it again: a lost URL is replaced by revoking the hook and creating another. Treat the URL as a password. The gateway never logs it (the token in the path is redacted in the request log and in error text, and the request log writes no query string), and neither should the caller or a proxy in front of it. Each call with a valid token logs the `hookId` and the session ([operations](operations.md#what-the-logs-hold)).

**The body.** The body of `messages.send` (text, media, location, contacts, a poll, an event, a group invite), or the short shape for a system that cannot build it:

```json
{ "to": "+52 55 0000 0001", "text": "Hola, tu pedido va en camino" }
```

`{ to, text }` is the same as `{ to, type: "text", body: text }`; the shape is chosen by the presence of `type`, and a mistake is reported against that shape, field by field; mixing the two shapes, or any field they do not name (a `sessionId` too), is `400 VALIDATION_ERROR`. The message goes out through the session **of the hook**, never one the caller names, and through the same path as `messages.send`: the send queue, the send policy, the pacing, the idempotency table. It answers like it: `201` with the message when it went out within `SEND_SYNC_TIMEOUT_MS`, `202` with the job otherwise or with `?wait=false`, and the errors of a send (`POLICY_BLOCKED`, `RECIPIENT_SUPPRESSED`, `SESSION_NOT_READY`, ...). `Idempotency-Key` (1 to 128 characters) makes a retry safe: the same key and request returns the first result with `Idempotent-Replayed: true`, the same key with another request is `422 IDEMPOTENCY_KEY_REUSED`. The key is kept apart per hook: two hooks of a session can use the same key without meeting, and it never meets a key of `messages.send`.

**The size.** The body is limited to 1 MiB, like every route but the send routes of a session, so media goes by `source.url` (public hosts only) or `source.messageId`, not as base64 (`413` otherwise). The send routes of a session accept 40 MiB because they ask for a key before the body is read; this one has no key to ask for.

**Refusals.** A malformed, unknown or revoked token is the same `401 UNAUTHORIZED`, whatever the body says, so the answer does not tell which tokens exist. Its message speaks of the hook URL, not of an API key. A URL the router refuses before any guard runs (a token too long for a path segment, or a broken percent escape) is `414` or `400` with the usual error body (`VALIDATION_ERROR`, a fixed message and the `requestId`), and never repeats the URL. A revocation takes effect at once: nothing about a token is cached. Fastify reads the body (1 MiB at most) and parses its JSON before any guard runs, so a body that is not JSON is `400` whatever the token; the token is checked before the body is validated against the send schema, so a caller without a valid token never reaches that validation or the send path. A request of a valid token counts against the allowance of its hook even when its body is then refused.

**Limits.**

- **Per hook:** `INBOUND_HOOK_MAX_PER_MINUTE` requests a minute (60 by default; a sliding window, counted from the first valid request, refusals not included). One more is `429 RATE_LIMITED` with `Retry-After`. It is stricter than the allowance of the address, which also applies (`RATE_LIMIT_MAX`, and what protects the route from a caller that invents tokens). The counters live in the memory of the process, so a restart resets them (the gateway is a single instance).
- **Per session:** `WEBHOOKS_MAX_PER_SESSION` active hooks (20 by default, the same number as for webhooks). One more is `409 MAX_INBOUND_HOOKS_REACHED`; revoking a hook frees its place. Revoked hooks stay in the list and do not count, until the daily purge deletes them (see *Retention and stale deliveries*): from then on the hook is gone from the list, revoking it again is `404`, and its URL answers the same `401` as before.

## Redis for the queues

BullMQ keeps the queues in Redis: the jobs of the deliveries (with the event, and the file in base64 for the webhooks in `inline` mode), the events held while their webhooks cannot be read (up to `WEBHOOK_HELD_EVENTS_MAX` and `WEBHOOK_HELD_EVENTS_MAX_BYTES`), the send queues and the schedules. Run Redis with **`maxmemory` set and `maxmemory-policy noeviction`**, never an `allkeys-*` or `volatile-*` policy: those delete queue keys to make room, and a job or a lock that disappears is a delivery or a send lost without any error. With `noeviction` a full Redis refuses new writes instead, which the gateway reports (`not_queued`, a failing enqueue) and the dead letters recover. Leave room for the worst case: the jobs kept after they finish (an hour of completed ones, a day of failed ones, an hour for the failed ones of an `inline` webhook) times the size of the events, the files included. The send queues are bounded in bytes (`SEND_QUEUE_MAX_BYTES_TOTAL`, see [send-queue.md](send-queue.md)), and so is the queue of the deliveries: the jobs that wait, run or wait for a retry may take `WEBHOOK_QUEUE_MAX_BYTES_PER_WEBHOOK` (64 MiB) for one webhook and `WEBHOOK_QUEUE_MAX_BYTES_TOTAL` (256 MiB) for all of them, so a consumer that is down cannot fill Redis with files (what a delivery that does not fit becomes is under [From event to delivery](#from-event-to-delivery)). The gateway keeps the count in memory, built from Redis at the first delivery after a start and read again, at most once a second, before it holds anything back. The held events have a budget of their own, `WEBHOOK_HELD_EVENTS_MAX_BYTES` (128 MiB), counted the same way over the ones that wait and the failed ones that are kept; until a first read after a start works, the bytes counted are only those this process added (the number is bounded all along). Outside the budgets: the finished delivery jobs (without files) and the deliveries that have no row (Postgres down). Each budget counts the data of the jobs, not what Redis and BullMQ add around it. When it is full the gateway stays up: a delivery that cannot be queued is a dead letter (`not_queued`), an incoming message that cannot be numbered is published again once there is room, and `retry-failed` sends the dead letters. Events that are not stored messages (acks, presence, state changes) are lost for that time. The compose files of the repository set the policy; `docker-compose.prod.yml` also requires the size, `REDIS_MAXMEMORY`, which is yours to choose for your host.

> **Status.** Milestone 7 is complete: the routes, the queue, the dispatcher, the processor, the retention job, the media block and the integration suite are in place. Milestone 8 adds the inbound hooks: the service (8.1) and the routes (8.2).
