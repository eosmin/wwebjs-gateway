import { ServiceBusyError, AppError, type ErrorCode } from '../common/errors.js'
import type { JsonInput } from '../database/models.js'
import type { MessageDto } from '../types/dto.js'
import type { OutboundContent, SendOptions } from '../whatsapp/whatsapp-client.port.js'

// What the worker does around the send, from the `humanize` field of the request
export interface HumanizeOptions {
  // 'auto' sizes the wait from the length of the text; a number is milliseconds
  typing?: 'auto' | number
  recording?: boolean
  markSeenFirst?: boolean
  // Shortest typing pause; the worker falls back to HUMANIZE_MIN_REPLY_DELAY_MS
  minReplyDelayMs?: number
}

// What a job sends: what the port's `sendMessage` takes, or the forward of a message the session
// already has (the port forwards through its own method, which answers nothing)
export type SendJobContent = OutboundContent | { type: 'forward'; messageId: string }

// The job as it lives in Redis. It carries everything the send needs, so a restart loses nothing.
export interface SendJobData {
  sessionId: string
  // Already resolved to a WhatsApp id: the phone lookup belongs to the caller
  chatId: string
  content: SendJobContent
  options?: SendOptions
  humanize?: HumanizeOptions
  idempotencyKey?: string
  // When the send was accepted, as a stamp that grows with every send (see SendQueueService.nextStamp)
  enqueuedAt: number
  // Milliseconds the job has already waited on the policy in earlier runs of the worker
  waitedMs?: number
  // When the send policy spent its budgets for this job: its retries before the dispatch, also after
  // a restart, do not spend them again
  budgetSpentAt?: number
  // Set right before the call to WhatsApp. A job that is picked up again with it set may have been
  // sent already, so it ends as UNKNOWN_OUTCOME instead of going out twice.
  dispatchedAt?: number
  // Set when the job ended and its file was dropped from Redis: it can never be sent again
  mediaDiscarded?: true
}

export type NewSendJob = Omit<
  SendJobData,
  'enqueuedAt' | 'waitedMs' | 'budgetSpentAt' | 'dispatchedAt' | 'mediaDiscarded'
>

// The data of a job without the file it carries, for a job that ended: its answer is in the result,
// and keeping the file for as long as the job is kept would fill the Redis the byte budget protects.
// undefined: there is no file to drop.
export function withoutMedia(data: SendJobData): SendJobData | undefined {
  const { content } = data
  if (content.type !== 'media' || data.mediaDiscarded) return undefined
  return {
    ...data,
    content: { ...content, media: { ...content.media, data: '' } },
    mediaDiscarded: true
  }
}

// The data of a job that ended, without what only a job that may still run needs: its file, and what
// it paid to the budgets, so a retry by hand pays again. undefined: there is nothing to drop.
export function endedData(data: SendJobData): SendJobData | undefined {
  const rest = withoutMedia(data)
  if (data.budgetSpentAt === undefined) return rest
  const unpaid = { ...(rest ?? data) }
  delete unpaid.budgetSpentAt
  return unpaid
}

// The bytes the data of a job takes in Redis. The file is base64, one byte a character, so it is
// counted by its length instead of being copied into a second JSON text.
export function jobDataBytes(data: SendJobData): number {
  const rest = withoutMedia(data)
  const file = data.content.type === 'media' && rest ? data.content.media.data.length : 0
  return Buffer.byteLength(JSON.stringify(rest ?? data)) + file
}

export interface SendErrorBody {
  code: ErrorCode
  message: string
  details?: Record<string, unknown>
}

// How a job ended. A failed send is a finished job, not a failed BullMQ job: BullMQ would retry it.
// A forward ends without a message: WhatsApp answers nothing, and the gateway does not guess which
// message in the chat is the forwarded one
export type SendJobOutcome =
  { ok: true; message?: MessageDto } | { ok: false; error: SendErrorBody }

export type SendJobStatus =
  | { jobId: string; status: 'queued' | 'active' }
  | { jobId: string; status: 'sent'; message?: MessageDto }
  | { jobId: string; status: 'failed'; error: SendErrorBody }

// What the processor reports besides the outcome, for the bookkeeping around it
export interface SendJobResult {
  outcome: SendJobOutcome
  // A WhatsApp failure or an ack -1: it feeds the health throttle and the circuit breaker
  hardFailure: boolean
}

// `Date` does not survive the trip through Redis: it comes back as an ISO string
export function reviveContent(content: SendJobContent): SendJobContent {
  if (content.type !== 'event') return content
  return {
    ...content,
    startTime: new Date(content.startTime),
    ...(content.endTime === undefined ? {} : { endTime: new Date(content.endTime) })
  }
}

export function toErrorBody(error: unknown): SendErrorBody {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: { ...error.details } })
    }
  }
  return { code: 'INTERNAL', message: 'Unexpected failure while sending' }
}

export const failure = (error: SendErrorBody, hardFailure = false): SendJobResult => ({
  outcome: { ok: false, error },
  hardFailure
})

// What the idempotency table stores of an outcome. The round trip drops what JSON cannot hold, and the
// cast is safe because the result is JSON by construction.
export const outcomeToJson = (outcome: SendJobOutcome): JsonInput =>
  JSON.parse(JSON.stringify(outcome)) as JsonInput

// A send request that has no time left to be queued: its caller is about to get (or has got) a 504,
// and a send queued now would go out behind it, twice if it is repeated without a key
export const sendTooLate = (retryAfterMs: number): ServiceBusyError =>
  new ServiceBusyError(
    'PREPARATION_TIMEOUT',
    Math.max(1, Math.ceil(retryAfterMs / 1000)),
    true,
    'The send took too long to prepare, so the message was not queued',
    { queued: false }
  )
