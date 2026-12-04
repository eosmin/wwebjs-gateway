# Inbound message ordering

A contact with no connectivity writes several messages; when WhatsApp reconnects it delivers them in one burst, in any arrival order. The gateway holds such a burst briefly and publishes it sorted by the time the sender wrote each message, so `seq` order equals conversation order.

Ordering applies to the `message` and `message_create` events only (and to every message, own ones included). Every other event passes straight through, except the events about a message that is currently held (see [Events about a held message](#events-about-a-held-message)).

## The pipeline

Every event of a session goes through the same steps, one event at a time, in the order the client emitted them:

1. **Dedupe.** Events that carry a message are claimed in Redis (`SET dedupe:<session>:<event>:<message id>[:<ack or hash>] NX EX 600`); a repeat inside ten minutes is dropped. `message_ack` is keyed by message and ack, `message_edit` and `message_reaction` by a hash of the new text or emoji (never the text itself). If Redis is not connected the check is skipped at once, and if it does not answer within a second it is abandoned: the event is processed anyway. Redis can also lose its keys (a restart without persistence, an eviction), and a repeat would then be published a second time, so `message` and `message_create` have a second, durable record: once the message is stored, the event name is added to `messages.seenEvents` with one conditional `UPDATE` (the first copy wins, however many race), and a copy that finds its name already there is dropped. `message` and `message_create` are recorded apart, so the two events of one message are still both published. The other events (`message_ack`, `message_edit`, ...) rely on Redis alone and stay at-least-once. If the database does not answer, the event goes on (at-least-once again).
2. **Store.** `message` and `message_create` are upserted into `messages` with `emittedAt` null; `message_ack` moves the stored ack forward (an older ack never lowers a newer one; `-1`, an error, applies only to a message with no ack yet or still pending (`0`), so a late copy of an error never lowers an ack that says the message was sent, delivered or read). The same holds when a copy of the whole message arrives late: the upsert refreshes the text and the data but sends its ack through the same forward-only update, so an ack of 1 after a 3 leaves the 3, whatever the order concurrent copies finish in. A failure is logged, counted in `gw_pipeline_errors_total{stage="store"}` and never blocks the stream.
3. **Order.** The order buffer below decides whether the message is published now or held.
4. **Stamp and publish.** `seq` comes from a Redis `INCR seq:<session>` when the event is published, so `seq` order equals the corrected order. All the events of a session, those of the client and the ones the gateway makes up (`session_status`, `message_sent`, ...), are stamped and delivered through one queue, so `seq` order is also delivery order. A batch is published without any other event in the middle.
5. **Mark.** The stored rows get `emittedAt`.

`seq` keeps growing across restarts because it lives in Redis, which runs with AOF (TDD §6.14). If Redis loses its data, the counter does not go back below what the session delivered. Because AOF syncs every second, a crash of Redis can also lose about a second of increments. A bound reserved in Postgres and the last `seq` kept in memory stop a `seq` from repeating, at the price of gaps of at most 100 numbers; see [Redis restarts and `seq`](sessions.md#redis-restarts-and-seq).

## The algorithm

1. A message is **late** when `receivedAt − sentAt` is greater than `INBOUND_LATE_THRESHOLD_S` (3 s by default). `sentAt` is the timestamp WhatsApp gives the message; `receivedAt` is when the gateway got it.
   WhatsApp sometimes gives a message no timestamp, or one that is not a date (NaN, Infinity, beyond year 275760): `timestamp` is then `null`, and the message is NOT dropped. A timestamp that is not a date is also logged (`A message came with a timestamp that is not a date; dated by its arrival`). Its `sentAt` is the moment the gateway mapped it, so it is never late and it keeps its arrival position. That moment is taken on each mapping: the stored row keeps the first value, while a later `fetchMessages` of the same message answers a newer one. Deduplication and `seq` use the message id, never `sentAt`.
2. A message that is not late, in a chat with nothing held, is published at once: normal chats pay no delay.
3. Otherwise the message joins the buffer of its chat. A real-time message that arrives while the chat has a buffer open joins it too, so it cannot overtake the older ones.
4. Every arrival restarts a debounce timer of `INBOUND_ORDER_WINDOW_MS`. The buffer is flushed early when it has been open `INBOUND_ORDER_MAX_HOLD_MS`, or holds `INBOUND_ORDER_MAX_MESSAGES` messages.
5. On flush the messages are sorted by `sentAt`. Ties in the same second are broken by the order WhatsApp Web shows in that chat (one `fetchMessages` per flush, matched by message id), then by `receivedAt`, then by arrival. A message WhatsApp Web does not list sorts after the ones it lists. If the fetch fails, the last two tiebreaks still apply.
6. Each message is published with `data.ordering = { held: true, reordered, heldMs }`. `reordered` is true when its position changed against the order it arrived in (a late message that moves to the front also shifts the ones behind it, and those are flagged too); `heldMs` is how long it waited.
7. `seq` is assigned when the message is published, after sorting.

A chat whose buffer is being released keeps queueing new messages behind it, so a later message never overtakes a batch that is still being published.

## `message_batch`

When a flushed buffer holds two or more messages **from the contact** (`fromMe=false`), one `message_batch` event follows them. It carries every message of the burst in order, including the ones the session or the phone sent, so a bot sees what was already answered: `messages`, `firstSentAt`, `lastSentAt`, `count`, the first `origin` found, and `reason` (`burst`, or `reconcile` when the reconciler offered any of them; a message already held keeps the reason it was first offered with). Check `fromMe` on each message. A burst of only your own messages makes no batch. Chatbots should answer once per `message_batch` instead of once per `message`. `MESSAGE_BATCH_ENABLED` (`true` by default) switches the event: with `false` the gateway never publishes a `message_batch`, for a consumer that wants to handle each message itself. A webhook or socket client subscribed to `message_batch` (it is in the default events of a webhook) then receives only the individual `message` events, so a bot that answers once per batch must be switched to `message` first. Nothing else changes: the messages still go through dedupe, store, the order buffer, `seq` and publish, one by one and in the same order, and a held message is still marked `emittedAt` and replayed after a crash. The variable is read when a session starts and is gateway-wide; there is no per-session switch.

## Events about a held message

`message_ack`, `message_edit`, `message_reaction` and `message_revoke_*` for a message that is still held wait behind it and are published right after it. Once the message is out they pass through as usual. The twin event of a held message (wwebjs emits `message` and `message_create` for the same incoming message) waits behind it too, so both are published, in the order they arrived.

## Catch-up reconciliation

Downtime, a dropped connection or a missed event can leave messages that WhatsApp holds and the gateway never saw. On every `ready` (first start, reconnect, restart), unless `RECONCILE_ON_READY=false`, the gateway reads the chat list of the session and visits up to `RECONCILE_MAX_CHATS` chats, the most recently active first. A chat is visited when it has unread messages or its last activity is newer than the last event the gateway recorded for the session (`lastEventAt` of the session; with none on record, every active chat qualifies); chats quiet for longer than `RECONCILE_LOOKBACK_HOURS` and channels are never visited.

From each chat it fetches the last `RECONCILE_FETCH_LIMIT` messages and keeps the **incoming** ones sent within the lookback that are not stored yet. Those go through the same path as a live message: dedupe, store, order buffer. They are held in the chat's buffer even when they are not late, sorted by `sentAt` and published as one burst whose `message_batch` has `reason: 'reconcile'` (a recovered message that lands in a buffer already open for a live burst makes that batch `reconcile` too). A message that a live event delivered in the meantime is dropped by the dedupe, so nothing is published twice. Own messages are never recovered.

`lastEventAt` is the time the sender wrote the last **incoming message** the session received live and stored (never later than now, and it only moves forward). Messages the reconciliation recovers, `ready` and the other events do not move it, and neither does a backlog that WhatsApp delivers as live events after a restart (its messages are old), otherwise the pass would find the baseline already at "now" and skip what it is looking for. It is written to the `sessions` row at most once a minute and again when the session stops, so after a crash it can be up to a minute behind, which only makes the pass visit more chats. Because there is one baseline per session, a message missed while the connection stayed up in a chat that has since been read is not recovered; a chat with unread messages always is.

The pass runs in the background and never blocks the session. It stops as soon as the run it started on ends (the session disconnected or restarted), and a failure on one chat is logged and skipped. `gw_reconcile_recovered_total` counts the messages it recovered. `RECONCILE_MAX_CHATS=0` or `RECONCILE_LOOKBACK_HOURS=0` turns the pass off.

## Crash safety

Held messages are stored with `emittedAt` null. The buffer keeps nothing durable: when the process stops, whatever it held is dropped. On every `ready` (first start, reconnect, restart) the pipeline feeds the stored incoming rows with `emittedAt` null back through the buffer, oldest first, and they are published sorted like any burst. A message already held in memory is not fed twice.

A long outage can leave any number of those rows, so they are read a page at a time (`INBOUND_ORDER_MAX_MESSAGES` rows, also with ordering off), and the next page is read once the previous one went out and was marked. A backlog longer than a page therefore leaves as several bursts, each with its own `message_batch`; a chat with more than fits in a page takes turns with the others. While a chat still has rows that were not read, its new incoming messages are stored and wait behind them, and so do the `message_create` twin of such a message and the events about any unread one (these wait in memory only: the twin is rebuilt from the stored row, and past 1000 waiting events the next one is published at once, ahead of its message). Chats without a backlog are not delayed. Our own messages are not replayed, so one sent meanwhile can be published ahead of the older incoming ones. A page that cannot be read, published or marked as published, and a list of the chats that cannot be read, are retried with the waits described below; what went out and could not be marked (in a recovery or live) is marked again, not published again, and nothing more is read before that. A process that stops before the mark is stored publishes it again. See [ADR 0029](adr/0029-recover-unpublished-messages-a-page-at-a-time.md).

The `ack` of a recovered message, and of a message listed by `GET .../stored-messages`, is the latest one the gateway received, not the one the message had when it was stored. Nothing is lost: a stored message is published later, in order, from the database. A recovered message is published as `message` (the `message_create` twin is not stored), and without text when `STORE_MESSAGE_BODIES=false`.

The events about a held message (ack, edit, reaction, revoke) are not stored, so a crash loses them. A clean
shutdown does not: for an incoming message it keeps back, it writes them to Redis
(`parked:<session>:<message id>`, a list that expires after seven days; it holds message content), and the
replay publishes them right behind their message, then removes the list. They are lost only if Redis
cannot take the write, or if no `ready` comes within those seven days
([ADR 0031](adr/0031-cap-the-shutdown-phases-and-park-late-events.md)).

The same holds when publishing fails (Redis cannot assign a `seq`, or is not connected). The buffer never retries a batch: it cannot tell which messages were already published, and a retry would duplicate them. The pipeline stops the batch at the first failure, marks the messages that did go out, and replays the chat from the rows still unpublished, in order, after 5 seconds. Each new failure of the chat doubles the wait, up to 60 seconds, and a successful publish resets it. The replayed messages form a burst of their own; its `message_batch` also lists the messages of the original burst that had already gone out, so a bot that reads only batches sees the whole burst (this context lives in memory: after a restart the batch holds the recovered messages only). A batch whose summary alone fails is not replayed. Events about a held message (acks, edits, reactions, revokes) are not stored for replay: if publishing them fails, they are dropped and counted, and the message itself is not affected. Until the replay, newer messages of the chat can be published before the ones that failed, so consumers must sort by `sentAt`.

A recovery on `ready` does not wait for the messages being published at that moment; it skips them, and it skips the ones that were marked as published while it was reading the table. When a session stops, the batch being published finishes its current message and no more: the rest stays stored for the next start. The events about a message of a failed batch (acks, edits, reactions, revokes) wait for the replay and go out right behind it, under the same event name it arrived with. A stored row that no longer fits the DTO (written by another version) is counted once and marked as published, since it can never be sent. If a message cannot be stored, its dedupe claim in Redis is released, so the repeat of the event is processed. A crash between the claim and the store still loses that one event (the repeat is dropped as a duplicate for ten minutes); the reconciler can recover it from WhatsApp on a later `ready`, once the claim has expired. An event about a message (ack, edit, reaction, revoke) that arrives after its batch failed and before the replay is published at once, ahead of the message: sort by `sentAt` and treat an event about a message you have not seen as early. An outgoing message whose publish fails is not replayed (only incoming messages are stored for replay).

If the process dies after publishing a message and before marking it, the message is published again on the next `ready`, with a new event `id`. Delivery is at-least-once: **drop duplicates of a message by `data.id`**, not only by the `id` of the event.

Every failure of the pipeline is counted in `gw_pipeline_errors_total` by stage (`dedupe`, `store`, `publish`, `replay`, `event`), and logged with the error class only, never the message. A stage that keeps failing logs once every 10 seconds; the counter still counts every failure.

## Configuration

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `INBOUND_ORDERING_ENABLED` | `true` | Turns the buffer off for every session (a session can also turn it off with `settings.ordering.enabled`) |
| `INBOUND_LATE_THRESHOLD_S` | `3` | Seconds of `receivedAt − sentAt` after which a message is late |
| `INBOUND_ORDER_WINDOW_MS` | `1500` | Debounce: how long the buffer waits for earlier messages after the last arrival |
| `INBOUND_ORDER_MAX_HOLD_MS` | `5000` | Longest a buffer stays open, whatever keeps arriving |
| `INBOUND_ORDER_MAX_MESSAGES` | `200` | Messages that force a flush |

See [config-reference.md](config-reference.md) for the validation rules.

## Limits

- WhatsApp timestamps have **1-second resolution**. Messages written in the same second can only be ordered the way WhatsApp Web shows them; the gateway cannot do better.
- Ordering is best effort for messages the contact wrote while offline: a message that reaches the gateway after its buffer was flushed is published after it, on its own or in a later buffer.
- Lateness compares the gateway clock with the WhatsApp timestamp. Keep the host clock synchronized (NTP): a clock more than `INBOUND_LATE_THRESHOLD_S` ahead makes every message late, and every chat then pays the debounce; a clock behind disables the hold.
- Delivery to consumers is at-least-once.

## Recommended consumer pattern

React to `message_batch` and answer once. As a safety net, sort the messages you process by `sentAt` and drop duplicates by message `id` (`data.id`).
