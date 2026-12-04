# ADR 0026: a send spends the budgets of the policy once, not once per try

Status: Accepted (2026-12-04)

## Context

A send that fails before the call to WhatsApp is tried again, and each try asks `SendPolicyService.admit`, which spent the
session and per-chat budgets on every `allow`. One message against a client that is `ready` but broken could use up the
budgets of the session and end `POLICY_DELAY_EXCEEDED` instead of its real failure. The same happened to a job that was
admitted and then yielded to a shutdown, or whose process died before the dispatch mark.

## Decision

- The job records when its budgets were spent (`budgetSpentAt`), written to Redis right after the admission, and hands it
  back to every later admission. The record is dropped when the job ends.
- Such an admission is still judged by every rule that refuses (suppression, opt-outs the policy had not seen, cold sends
  off, unreachable, duplicate content, cold sends of the day) and waits for quiet hours. It neither waits for a budget or
  the pacing of the chat nor spends them.
- It does save that the message leaves now: the interval of the chat, the gap between cold sends and the duplicate guard
  count from this try (so does the slot of the day of a cold chat this send opened), and it is not allowed when that cannot
  be saved.
- It pays again when an hour has passed, or when the send became cold and the chat is not among the cold chats of the day.

## Consequences

- A process that dies between the saved policy state and the write of the job spends the budgets twice for that one send.
  A write of the job that fails does not stop the send and costs at most the same.
- A retry that goes out up to an hour after it paid is not counted in the token buckets of the minute it leaves, neither
  those of the session nor the one of the chat.
- A retry does not wait for the interval of the chat or the cold gap. A session has one job in hand and its tries follow
  each other in the lane, so nothing else is sent between them; only a paid job that leaves the lane (quiet hours that
  start between two tries, or a shutdown) can come back right behind another send.

## Alternatives considered

- Giving the budgets back when a try fails: token buckets and the pacing of a chat would have to be rolled back around
  whatever was spent in between, and a crash would skip the refund.
- Not asking the policy again: an opt-out or the start of quiet hours between two tries would be ignored.
- The paid jobs kept in the policy state: atomic with the spending, but a second list to bound and to clean up, and a
  state an older version would read as unreadable.
