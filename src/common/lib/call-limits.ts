import type { AppConfig } from '../../config/env.schema.js'

// The deadline the WhatsApp adapter gives the calls that take long (sending and moving media, the
// operations whose time grows with their input, TDD §6.3). The HTTP backstop must wait longer than it.
export const LONG_CALL_TIMEOUT_MS = 180_000

const BACKSTOP_GRACE_MS = 5000

// How long a request is given before the HTTP backstop answers 504 (the TimeoutInterceptor)
export const requestLimitMs = (
  config: Pick<AppConfig, 'WA_CALL_TIMEOUT_MS' | 'SEND_SYNC_TIMEOUT_MS'>
): number =>
  Math.max(config.WA_CALL_TIMEOUT_MS, LONG_CALL_TIMEOUT_MS, config.SEND_SYNC_TIMEOUT_MS) +
  BACKSTOP_GRACE_MS

// A request waits at most this long for its turn to download media
export const MEDIA_TURN_WAIT_MS = 60_000

// Adding a send to the queue takes up to three bounded steps (open, count, add), and this much is
// left over to write the answer
const ENQUEUE_STEPS = 3
const ANSWER_MARGIN_MS = 2000

// The time of a send request, from its start, in which it may still be queued and waited for: past
// it the backstop would answer 504 for a send that goes out afterwards. Never less than half of the
// request, so a very long SEND_ENQUEUE_TIMEOUT_MS cannot refuse every send.
export const sendBudgetMs = (
  config: Pick<AppConfig, 'WA_CALL_TIMEOUT_MS' | 'SEND_SYNC_TIMEOUT_MS' | 'SEND_ENQUEUE_TIMEOUT_MS'>
): number => {
  const limit = requestLimitMs(config)
  return Math.max(
    limit - ENQUEUE_STEPS * config.SEND_ENQUEUE_TIMEOUT_MS - ANSWER_MARGIN_MS,
    Math.floor(limit / 2)
  )
}
