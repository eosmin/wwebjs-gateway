# ADR 0028: the unpublished messages are recovered a page at a time

Status: Accepted (2026-12-04)

## Context

On every `ready` the pipeline fed every stored incoming message with `emittedAt` null back through the order buffer
(TDD §6.4), read with one query without a limit and held in memory at once. A long outage of Redis or of the gateway can
leave any number of them: the read could outgrow the memory of the process or fail on every `ready`, and then nothing of
it would ever be published.

## Decision

- The recovery reads at most `INBOUND_ORDER_MAX_MESSAGES` rows (plus one, to know whether there are more) and reads the
  next page only when the previous one went out and was marked. There is no cursor: what was published drops out of the
  next read. A chat with more than fits in a page goes to the back of the queue.
- It does not stop the stream while it waits: events keep being stored as they arrive. A new incoming message of a chat
  that still has unread rows is not published; it stays in the table and a page reads it after the older ones. Its
  `message_create` twin and the events about an unread message wait in memory and go out behind it.
- A page that cannot be read, published or marked stops its chat (or the recovery) until a retry with the backoff of the
  replay. So does the list of chats. What went out and could not be marked is marked again on its own retry, and before
  more is read; its events are not held.
- A chat with more than fits in what is left of a page waits for the next one, so a burst is only cut when it is longer
  than a page.
- At most 1000 events wait in memory for unpublished messages; of a twin only its name is kept.

## Consequences

- While a chat has a backlog, its new messages wait for it. Chats without one are not delayed.
- A backlog longer than a page leaves as several bursts, each with its own `message_batch`. As with a burst of more
  than `INBOUND_ORDER_MAX_MESSAGES`, a last burst of one message has none, and messages of the same second on both sides
  of a cut are ordered by arrival and id, not by the order of the chat.
- Our own messages are not part of the backlog (only incoming rows are replayed): one sent while a chat is being
  recovered can be published ahead of the older incoming ones.
- The list of chats with something to recover is still read at once; it holds ids only.

## Alternatives considered

- Reading in pages and feeding them all at once: bounds the query and not the memory, which is what a long outage fills.
- Holding the events back until the recovery ends: new messages would not be stored meanwhile, and a crash would lose
  them.
- A keyset cursor over `sentAt`: a message that arrives late with an older time would fall behind the cursor and wait
  for the next `ready`.
