import { Logger } from '@nestjs/common'

import { AppError, ConflictError, ValidationError, WhatsAppError } from '../common/errors.js'
import { abortableSleep } from '../common/lib/abortable-sleep.js'
import { resolveTypingMs, typingSegments } from '../common/lib/humanize.js'
import { IntervalThrottle } from '../common/lib/throttle.js'
import { isChannelId } from '../common/lib/wa-id.js'
import type { AppConfig } from '../config/env.schema.js'
import { isRedisOutOfMemory } from '../infra/redis/redis-errors.js'
import type { MessageDto } from '../types/dto.js'
import { PolicyRule } from '../types/send-policy.dto.js'
import { WaDisconnectedError, WaMappingError, WaTimeoutError } from '../whatsapp/wa-errors.js'
import type { WhatsAppClientPort } from '../whatsapp/whatsapp-client.port.js'

import type { SendPolicyService } from './send-policy.service.js'
import {
  failure,
  reviveContent,
  toErrorBody,
  type SendJobData,
  type SendJobResult,
  type SendErrorBody
} from './send-queue.job.js'

type Config = Pick<
  AppConfig,
  | 'SEND_MIN_INTERVAL_MS'
  | 'SEND_JITTER_MS'
  | 'SEND_MAX_WAIT_MS'
  | 'SEND_NOT_READY_RETRY_MS'
  | 'HUMANIZE_MIN_REPLY_DELAY_MS'
>

export interface SendJobDependencies {
  config: Config
  // The client of the session when it is ready; throws SESSION_NOT_READY otherwise
  requireReady: (sessionId: string) => WhatsAppClientPort
  policy: Pick<SendPolicyService, 'admit'>
  random?: () => number
}

// What the processor needs from the job it runs, so it never touches BullMQ
export interface SendJobHooks {
  recordBudgetSpent: (at: number) => Promise<void>
  markDispatched: () => Promise<void>
  clearDispatched: () => Promise<void>
  // Moves a job that waits for its own chat to the delayed set. It leaves by throwing; resolving
  // means it could not be moved, and the job waits where it is
  leaveLane: (delayMs: number, waitedMs: number) => Promise<void>
}

// The worker was asked to stop while the job waited: the job goes back to the queue with the time
// it has already waited, and the next run of the worker (this process after a restart) takes it up
export class SendJobYield extends Error {
  constructor(readonly waitedMs: number) {
    super('The send job yielded to a shutdown')
    this.name = 'SendJobYield'
  }
}

// The send policy holds a cold send for rules that only apply to cold sends (quiet hours, the gap
// between two cold sends): the wait can be hours and says nothing about the other chats of the
// session. The job leaves the lane for the delayed set instead of holding it, and the worker takes
// the next job. A long wait for the pacing of a chat leaves it too (`leaveLane`); the budgets of the
// session, which every send shares, and the short waits of a chat keep the job in the lane.
export class SendJobDelayed extends Error {
  constructor(
    readonly delayMs: number,
    readonly waitedMs: number
  ) {
    super('The send job was held by a rule that only applies to cold sends')
    this.name = 'SendJobDelayed'
  }
}

const COLD_ONLY_RULES: ReadonlySet<PolicyRule> = new Set([
  PolicyRule.QUIET_HOURS,
  PolicyRule.COLD_SEND_GAP
])
const CHAT_RULES: ReadonlySet<PolicyRule> = new Set([
  PolicyRule.PER_CHAT_INTERVAL,
  PolicyRule.PER_CHAT_PER_MINUTE
])
// A wait of one chat up to this long is cheaper in the lane: a job that leaves it comes back behind
// everything that is waiting, so an ordinary pause between two replies would grow with the backlog
const CHAT_WAIT_IN_LANE_MS = 5000

const isLongChatWait = (rule: PolicyRule, delayMs: number): boolean =>
  CHAT_RULES.has(rule) && delayMs > CHAT_WAIT_IN_LANE_MS

const bodyOf = (data: SendJobData): string | undefined => {
  if (data.content.type === 'text') return data.content.body
  return data.options?.caption
}

const outOfMemory = (): SendErrorBody => ({
  code: 'QUEUE_UNAVAILABLE',
  message: 'The send queue (Redis) had no memory left, so the message was not sent'
})

const isNotReady = (error: unknown): boolean =>
  error instanceof ConflictError && error.code === 'SESSION_NOT_READY'

// The browser or the page was in trouble: before the dispatch mark nothing was sent, whatever it says
const isSessionTrouble = (error: unknown): boolean =>
  error instanceof WaDisconnectedError || error instanceof WaTimeoutError

// A failure that proves nothing reached WhatsApp, so the send may be tried again
const isBeforeDispatch = (error: unknown): boolean =>
  (error instanceof WaDisconnectedError || error instanceof WaTimeoutError) && !error.dispatched

// Sends the jobs of ONE session, one at a time (the queue gives concurrency 1), so it can keep the
// pacing clock in a field. It waits for the session, asks the send policy, paces, humanizes and
// dispatches; it decides how the send ended and leaves the bookkeeping to the queue service.
export class SendJobProcessor {
  private readonly logger = new Logger(SendJobProcessor.name)
  private readonly throttle: IntervalThrottle

  constructor(
    private readonly sessionId: string,
    private readonly deps: SendJobDependencies
  ) {
    this.throttle = new IntervalThrottle({
      minIntervalMs: deps.config.SEND_MIN_INTERVAL_MS,
      jitterMs: deps.config.SEND_JITTER_MS,
      ...(deps.random === undefined ? {} : { random: deps.random })
    })
  }

  async run(data: SendJobData, hooks: SendJobHooks, signal: AbortSignal): Promise<SendJobResult> {
    // A previous run set the mark and never reported: the message may be out already
    if (data.dispatchedAt !== undefined) {
      return failure(
        {
          code: 'UNKNOWN_OUTCOME',
          message:
            'The gateway stopped while this message was being sent, so whether it was delivered is unknown. Check the chat before sending it again.',
          details: { dispatchedAt: new Date(data.dispatchedAt).toISOString() }
        },
        false
      )
    }

    // Only a retry by hand (the queue dashboard) brings back a job that ended
    if (data.mediaDiscarded) {
      return failure({
        code: 'INTERNAL',
        message: 'The file of this send was dropped when it ended, so it cannot be sent again'
      })
    }

    const startedAt = Date.now()
    const waited = (): number => (data.waitedMs ?? 0) + (Date.now() - startedAt)
    // Every wait goes through here, so a shutdown always ends in a yield
    const pause = async (ms: number): Promise<void> => {
      if (!(await abortableSleep(ms, signal))) throw new SendJobYield(waited())
    }

    // When the client of the session first failed before the dispatch, so the retries have a budget of their own
    let troubleSince: number | undefined
    let spentAt = data.budgetSpentAt
    for (;;) {
      const client = await this.awaitReady(pause)
      if ('outcome' in client) return client
      const rejected = await this.awaitPolicy(data, spentAt, waited, pause, hooks, async at => {
        spentAt = at
        await this.rememberSpent(hooks, at)
      })
      if (rejected) return rejected
      await this.pace(pause)

      let marked = false
      try {
        await this.humanize(client, data, pause)
        const unmarked = await this.whenThereIsRoom(() => hooks.markDispatched(), pause)
        if (unmarked) return unmarked
        marked = true
        return await this.dispatch(client, data)
      } catch (error: unknown) {
        if (error instanceof SendJobYield) throw error
        // Not the send but the queue itself failed: nothing was dispatched
        if (!marked && !(error instanceof AppError)) throw error
        if (marked ? isBeforeDispatch(error) : isSessionTrouble(error)) {
          const uncleared = await this.whenThereIsRoom(() => hooks.clearDispatched(), pause)
          if (uncleared) return uncleared
          troubleSince ??= Date.now()
          if (this.outOfTime(troubleSince)) return failure(toErrorBody(error))
          // No hammering of a client that keeps failing
          await pause(this.deps.config.SEND_NOT_READY_RETRY_MS)
          continue
        }
        return marked
          ? this.afterDispatch(error)
          : failure(toErrorBody(error), error instanceof WhatsAppError)
      }
    }
  }

  // Writes the dispatch mark, or takes it back. A Redis with no memory left refuses the write while the
  // send has not gone out, and it was accepted: only the write is repeated (the budgets of the policy
  // are spent and the typing was shown), for as long as a send waits for its session. Resolves with
  // the failure when there was no room in time; any other error is thrown.
  private async whenThereIsRoom(
    write: () => Promise<void>,
    pause: (ms: number) => Promise<void>
  ): Promise<SendJobResult | undefined> {
    const since = Date.now()
    for (;;) {
      try {
        await write()
        return undefined
      } catch (error: unknown) {
        if (!isRedisOutOfMemory(error)) throw error
        if (this.outOfTime(since)) return failure(outOfMemory())
        await pause(this.deps.config.SEND_NOT_READY_RETRY_MS)
      }
    }
  }

  // Resolves with the client, or with the failure when the session did not come back in time
  private async awaitReady(
    pause: (ms: number) => Promise<void>
  ): Promise<WhatsAppClientPort | SendJobResult> {
    let notReadySince: number | undefined
    for (;;) {
      try {
        return this.deps.requireReady(this.sessionId)
      } catch (error: unknown) {
        if (!isNotReady(error)) return failure(toErrorBody(error))
        // The wait counts from the moment the session was found not ready, not from the moment the job was
        // queued: a job that was held for hours by a cold-send rule, or that waited out a restart, would
        // otherwise be failed the instant the session blinks
        notReadySince ??= Date.now()
        if (this.outOfTime(notReadySince)) return failure(toErrorBody(error))
        await pause(this.deps.config.SEND_NOT_READY_RETRY_MS)
      }
    }
  }

  // SEND_MAX_WAIT_MS is the time a job waits for a session that is not ready, counted from `since`
  private outOfTime(since: number): boolean {
    return Date.now() - since >= this.deps.config.SEND_MAX_WAIT_MS
  }

  // A delay is waited out here unless it leaves the lane (see `leavesTheLane`): a delayed job loses
  // its place in the session, though never in its conversation
  private async awaitPolicy(
    data: SendJobData,
    spentAt: number | undefined,
    waited: () => number,
    pause: (ms: number) => Promise<void>,
    hooks: SendJobHooks,
    onSpent: (at: number) => Promise<void>
  ): Promise<SendJobResult | undefined> {
    for (;;) {
      const body = bodyOf(data)
      let spentNow: number | undefined
      const decision = await this.deps.policy.admit({
        sessionId: this.sessionId,
        chatId: data.chatId,
        waitedMs: waited(),
        spentAt,
        onSpent: at => (spentNow = at),
        ...(body === undefined ? {} : { body })
      })
      if (decision.decision === 'allow') {
        if (spentNow !== undefined) await onSpent(spentNow)
        return undefined
      }
      if (decision.decision === 'reject') {
        return failure({
          code: decision.code,
          message: `The send policy refused this message (${decision.rule})`,
          details: { rule: decision.rule }
        })
      }
      if (COLD_ONLY_RULES.has(decision.rule)) {
        // SEND_POLICY_MAX_WAIT_MS does not count quiet hours, now or in what follows them
        const counted = decision.rule === PolicyRule.QUIET_HOURS ? 0 : decision.delayMs
        throw new SendJobDelayed(decision.delayMs, waited() + counted)
      }
      if (isLongChatWait(decision.rule, decision.delayMs)) {
        await hooks.leaveLane(decision.delayMs, waited() + decision.delayMs)
      }
      await pause(decision.delayMs)
    }
  }

  // Written at once, so a restart before the dispatch does not spend the budgets again. A write that
  // fails costs at most that, so the accepted send goes on
  private async rememberSpent(hooks: SendJobHooks, at: number): Promise<void> {
    await hooks.recordBudgetSpent(at).catch((error: unknown) => {
      this.logger.warn(
        `[${this.sessionId}] The spent budgets of a send were not recorded (${
          isRedisOutOfMemory(error) ? 'Redis out of memory' : toErrorBody(error).code
        })`
      )
    })
  }

  // SEND_MIN_INTERVAL_MS between two sends of the session, plus a random part up to SEND_JITTER_MS
  private async pace(pause: (ms: number) => Promise<void>): Promise<void> {
    const wait = this.throttle.reserve(this.sessionId)
    if (wait > 0) await pause(wait)
  }

  private async humanize(
    client: WhatsAppClientPort,
    data: SendJobData,
    pause: (ms: number) => Promise<void>
  ): Promise<void> {
    const humanize = data.humanize
    if (!humanize) return
    if (humanize.markSeenFirst) {
      // Marking as seen is a courtesy: the message goes out even when it fails
      await client.sendSeen(data.chatId).catch((error: unknown) => {
        this.logger.warn(`[${this.sessionId}] sendSeen failed (${toErrorBody(error).code})`)
      })
    }
    const typingMs = Math.max(
      resolveTypingMs(humanize.typing ?? 'auto', bodyOf(data)?.length ?? 0, this.deps.random),
      humanize.minReplyDelayMs ?? this.deps.config.HUMANIZE_MIN_REPLY_DELAY_MS
    )
    const state = humanize.recording === true ? 'recording' : 'typing'
    try {
      for (const segment of typingSegments(typingMs)) {
        await client.sendChatState(data.chatId, state)
        await pause(segment)
      }
    } finally {
      // Also when the send is given up: a typing indicator must never be left on
      await client.sendChatState(data.chatId, 'clear').catch(() => undefined)
    }
  }

  private async dispatch(client: WhatsAppClientPort, data: SendJobData): Promise<SendJobResult> {
    const content = reviveContent(data.content)
    if (content.type === 'forward') {
      await client.forwardMessage(content.messageId, data.chatId)
      return { outcome: { ok: true }, hardFailure: false }
    }
    if (isChannelId(data.chatId)) {
      // A channel is posted to with its own call, which takes text or one media file
      if (content.type !== 'text' && content.type !== 'media') {
        throw new ValidationError('VALIDATION_ERROR', 'A channel takes text or one media file')
      }
      const { caption, mentions } = data.options ?? {}
      const post = await client.sendChannelMessage(data.chatId, content, {
        ...(caption !== undefined && { caption }),
        ...(mentions !== undefined && { mentions })
      })
      return { outcome: { ok: true, message: post }, hardFailure: isAckError(post) }
    }
    const message = await client.sendMessage(data.chatId, content, data.options)
    return { outcome: { ok: true, message }, hardFailure: isAckError(message) }
  }

  // Whatever went wrong once the call may have reached WhatsApp. A WaOperationError is WhatsApp Web
  // saying the call failed, so it is a definite failure; every other class of wa-errors.ts needs a
  // row in the SEND_OUTCOMES table of the processor spec, which fails until it has one.
  private afterDispatch(error: unknown): SendJobResult {
    const dispatched =
      error instanceof WaTimeoutError ||
      error instanceof WaDisconnectedError ||
      error instanceof WaMappingError ||
      !(error instanceof AppError)
    if (dispatched) {
      return failure(
        {
          code: 'UNKNOWN_OUTCOME',
          message:
            'The send did not finish, so whether the message reached WhatsApp is unknown. It is not retried: check the chat before sending it again.',
          details: { cause: toErrorBody(error).code }
        },
        true
      )
    }
    return failure(toErrorBody(error), error instanceof WhatsAppError)
  }
}

const isAckError = (message: MessageDto): boolean => message.ack === -1
