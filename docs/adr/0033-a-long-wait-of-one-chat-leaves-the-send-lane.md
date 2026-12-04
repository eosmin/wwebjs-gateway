# ADR 0033: a long wait of one chat leaves the send lane, and quiet hours are not time waited

Status: Accepted (2026-12-04)

## Context

A session sends one job at a time. Only quiet hours and the gap between two cold sends moved a held job to the delayed
set; the pacing of one chat (`per_chat_interval`, `per_chat_per_minute`) was waited out in the lane, so one busy chat, or
a session that set a long interval, stopped every other conversation. Separately, the time held by quiet hours was added
to what the job had waited, so the first other delay after the window ended the send as `POLICY_DELAY_EXCEEDED`.

## Decision

- A wait for the pacing of one chat that is longer than 5 s moves the job to the delayed set. A shorter one stays in the
  lane. The budgets of the session stay in the lane whatever their length.
- If the job cannot be moved (Redis refuses the write) it waits in the lane, which needs no write.
- The wait of a job moved this way counts against `SEND_POLICY_MAX_WAIT_MS`, as it did in the lane.
- The hold of quiet hours does not count: the window is exempt from that limit, and so is the time it took.
- No rule that refuses a send changes. A job that comes back asks the policy again.

## Consequences

- The other chats of the session go out while one chat waits. The messages of that chat keep their order.
- A job that comes back from the delayed set joins the end of the waiting list: with a backlog, a long wait of one chat
  can end later than the policy asked. This is why short waits stay in the lane.
- While a chat is held, each of its later messages takes a turn of the worker, looks at the queue and steps aside again
  when the held one is due, at most every 30 s. With hundreds of messages queued for one chat the cost in Redis grows
  with the square of that backlog and the other chats wait for each sweep (not measured). They are still served, which
  they were not while the chat was waited out in the lane.
- A later message of a held chat that cannot step aside (three refused writes) runs, as it always has: late is better
  than lost. If Redis is back by then and the policy lets it go, it overtakes the held one. This could already happen
  behind a cold send; it can now happen behind a paced reply.
- A job that meets quiet hours on more than one day keeps the whole of `SEND_POLICY_MAX_WAIT_MS` for its other waits,
  which still add up from one day to the next.

## Alternatives considered

- Moving every wait of a chat out of the lane: the pause of 1.5 s between two replies would grow with the backlog of the
  session.
- A variable for the 5 s: nobody has a reason to tune it yet.
- Putting the returning job at the head of the waiting list: BullMQ promotes delayed jobs to its end, and moving it by
  hand would break the guarantees of the queue.
