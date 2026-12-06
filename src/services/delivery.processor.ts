import { performance } from 'node:perf_hooks'

import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { type Job, DelayedError, UnrecoverableError, Worker } from 'bullmq'

import { NotFoundError, ValidationError } from '../common/errors.js'
import { signWebhook, signWebhookV2 } from '../common/lib/crypto.js'
import { LogThrottle } from '../common/lib/log-throttle.js'
import { readPackageInfo } from '../common/lib/package-info.js'
import { RequestFailedError, postToPublicUrl } from '../common/lib/public-post.js'
import { retry } from '../common/lib/retry.js'
import type { SsrfPolicy } from '../common/lib/ssrf.js'
import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'
import {
  isDatabaseUnavailable,
  isRetrySafeDbError,
  isTransientDbError
} from '../database/db-errors.js'
import type { Webhook, WebhookDelivery } from '../database/models.js'
import {
  type DeliveryAttempt,
  DeliveriesRepository
} from '../database/repositories/deliveries.repository.js'
import { REDACTED } from '../infra/logger/redaction.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import { closeWorker } from '../infra/redis/bullmq-close.js'
import { RedisService } from '../infra/redis/redis.service.js'

import {
  DeliveryQueueService,
  CREDENTIAL_KEPT_SECONDS,
  DELIVERY_QUEUE_NAME,
  DeliveryJobData,
  type DeliveryOutcome
} from './delivery-queue.service.js'
import { type BreakerPass, WebhookBreaker } from './webhook-breaker.js'
import { REDACTED_EVENTS, payloadOptions, shapeForWebhook } from './webhook-payload.js'
import { WebhookService, receivesEvent } from './webhook.service.js'

// The attempt failed and BullMQ should try again (or, on the last one, give the job up). Its
// message is what the row keeps as `lastError`, so it is written to be shown.
export class DeliveryAttemptFailed extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeliveryAttemptFailed'
  }
}

// What the processor reads of a BullMQ job: the tests hand it exactly this
export type DeliveryJob = Pick<
  Job,
  'id' | 'data' | 'attemptsMade' | 'attemptsStarted' | 'timestamp' | 'opts' | 'moveToDelayed'
>

const MIN_LOCK_MS = 30_000
// The lock covers the address check (5 s), the request and the write of the row, and BullMQ renews
// it while the job runs; this is the margin before a job counts as stalled
const LOCK_MARGIN_MS = 20_000
// Short: an attempt cut here stalls and is made again (at least once), and the shutdown has 30 s in all
const CLOSE_TIMEOUT_MS = 3000
// So an attempt cut by more than one deploy is made again instead of ending as a dead letter
const MAX_STALLS = 5
const PING_EVENT = 'ping'
// The write of an attempt is tried this many times in all, with a jittered pause between them (up to
// 100 ms, doubling to 1.6 s: about 3 s of pauses at most). A database that hangs instead of failing
// gets no new try once the budget is spent: the job holds a slot of the worker meanwhile.
const RECORD_ATTEMPTS = 6
const RECORD_BACKOFF_MS = 100
const RECORD_BACKOFF_MAX_MS = 2000
const RECORD_BUDGET_MS = 10_000
// Tries once the shutdown has started: the close waits for the jobs in hand, not for long pauses
const RECORD_ATTEMPTS_CLOSING = 3

// A delivery that finds its webhook at the limit of deliveries in flight goes back to the queue for
// this long (plus up to the same again, so the deferred ones do not return together). One sent back
// more than DEFER_STEADY times belongs to a backlog the webhook will not clear soon: each further
// wait doubles, up to DEFER_MAX_MS, so the backlog costs fewer round trips.
const DEFER_MS = 500
const DEFER_STEADY = 8
const DEFER_MAX_MS = 8000
// Added to the wait of a delivery of a paused webhook, as a share of the pause, so the held ones do
// not return together
const HOLD_JITTER = 0.25
// A delivery that cannot read its webhook because Postgres is down waits this long (plus up to the
// same again) and asks again, for as long as the outage lasts
const DATABASE_DEFER_MS = 5000
const DATABASE_LOG_INTERVAL_MS = 30_000
// A job that cannot be moved back (Redis refuses the write: out of memory, a replica, loading) is
// moved again: letting the failure through spends an attempt on a delivery that was never sent.
// About 16 s of pauses at most.
const MOVE_ATTEMPTS = 8
const MOVE_BACKOFF_MS = 250
const MOVE_BACKOFF_MAX_MS = 4000

const DISABLED = 'The webhook is disabled'
const NO_CREDENTIAL = 'The event is stored without its credential and cannot be sent again'
const NOT_SUBSCRIBED = 'The webhook no longer receives this event'
const NOT_COMPLETED = 'The delivery could not be completed'
const EXPIRED_CREDENTIAL = 'The credential expired while the database was down'
const EXPIRED_WHILE_PAUSED = 'The credential expired while the webhook was paused'
const EXPIRED_WHILE_WAITING = 'The credential expired while the delivery waited'
const PAUSED_TOO_LONG = 'The webhook was paused for too long; retry the delivery once it answers'

type SendOutcome =
  | { delivered: true; statusCode: number }
  | { delivered: false; statusCode: number | null; error: string }

const isSuccess = (statusCode: number): boolean => statusCode >= 200 && statusCode < 300

// The stored copy of a qr or a pairing code is `{ qr: '[Redacted]' }` or `{ code: '[Redacted]' }`
function carriesRedactedCredential(event: string, data: unknown): boolean {
  if (!REDACTED_EVENTS.includes(event)) return false
  return typeof data === 'object' && data !== null && Object.values(data).includes(REDACTED)
}

// How long a delivery sent back by the limit waits, from how often the limit sent it back before
function deferDelayMs(sentBack: number): number {
  const doublings = Math.max(0, sentBack - DEFER_STEADY)
  return Math.min(DEFER_MAX_MS, DEFER_MS * 2 ** doublings)
}

const credentialLifeMs = ({ timestamp }: DeliveryJobData['envelope']): number =>
  Date.parse(timestamp) + CREDENTIAL_KEPT_SECONDS * 1000 - Date.now()

const isExpiredCredential = (envelope: DeliveryJobData['envelope']): boolean =>
  REDACTED_EVENTS.includes(envelope.event) && credentialLifeMs(envelope) < 0

// BullMQ counts every start of a job: more starts than attempts means it was sent back to wait
const wasSentBack = ({ attemptsStarted, attemptsMade }: DeliveryJob): boolean =>
  attemptsStarted - 1 > attemptsMade

// Sends the deliveries of the queue (TDD §6.9): one POST per attempt, signed with the secret the
// webhook has at that moment, to the URL it has at that moment, after the address check has run
// again. Every attempt reads the webhook, so a rotated secret or a changed URL applies to the
// deliveries that are waiting for a retry.
//
// Delivery is at least once: a process that dies after the receiver answered and before the row was
// written sends the job again. The receiver tells the repeat by `X-Gateway-Delivery`, which is the
// same on every attempt of a delivery.
//
// What an attempt may put in the row or in the log is fixed here: the kind of failure and the HTTP
// status. Never the URL (its path can be a secret), the secret, the signature or the payload.
@Injectable()
export class DeliveryProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DeliveryProcessor.name)
  private readonly userAgent = `wwebjs-gateway/${readPackageInfo().gatewayVersion}`
  private worker: Worker | undefined
  // Set at shutdown: nothing is tried again past it, the worker is waiting for the jobs in hand
  private closing = false
  // The deliveries of each webhook in flight in this process. The gateway runs as one instance, so
  // memory is the right place for the count (a second instance would hold a limit of its own).
  private readonly inFlight = new Map<string, number>()
  // How often the limit sent each waiting job back
  private readonly limited = new Map<string, number>()
  // Until when no dead letter is written after the database failed one: a held backlog would
  // otherwise try, and log, one write per job
  private deadLettersAfter = 0
  // An outage defers every job: one line per interval says so
  private readonly databaseDown = new LogThrottle(DATABASE_LOG_INTERVAL_MS)

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(WebhookService) private readonly webhooks: WebhookService,
    @Inject(DeliveriesRepository) private readonly deliveries: DeliveriesRepository,
    @Inject(MetricsService) private readonly metrics: MetricsService,
    @Inject(DeliveryQueueService) private readonly queue: DeliveryQueueService,
    @Inject(WebhookBreaker) private readonly breaker: WebhookBreaker
  ) {}

  onModuleInit(): void {
    if (this.config.ALLOW_PRIVATE_WEBHOOK_TARGETS) {
      this.logger.warn(
        'ALLOW_PRIVATE_WEBHOOK_TARGETS is on: webhooks may point at private and loopback addresses. Development only.'
      )
    }
    if (this.config.WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK >= this.config.WEBHOOK_WORKER_CONCURRENCY) {
      this.logger.warn(
        `WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK (${this.config.WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK}) is not below WEBHOOK_WORKER_CONCURRENCY (${this.config.WEBHOOK_WORKER_CONCURRENCY}): it limits nothing, and one webhook that never answers can take every slot.`
      )
    }
    const worker = new Worker(DELIVERY_QUEUE_NAME, (job, token) => this.process(job, token), {
      connection: this.redis.client,
      concurrency: this.config.WEBHOOK_WORKER_CONCURRENCY,
      maxStalledCount: MAX_STALLS,
      lockDuration: Math.max(MIN_LOCK_MS, this.config.WEBHOOK_TIMEOUT_MS + LOCK_MARGIN_MS)
    })
    // Backstop for what the attempt itself could not record (the database was down, the job stalled
    // too often): a job that BullMQ gives up must not leave its delivery pending for ever
    worker.on('failed', (job, error) => {
      // Set once the job will not be tried again
      if (job?.finishedOn !== undefined && job.finishedOn !== null) void this.queue.ended(job)
      void this.onFailed(job, error)
    })
    worker.on('completed', job => {
      void this.queue.ended(job)
    })
    // Without a listener an error of the connection would be thrown as an uncaught exception
    worker.on('error', error => {
      this.logger.error(`Delivery worker error: ${error.message}`)
    })
    this.worker = worker
  }

  // Before Redis closes. close() waits for the attempts in hand; one stuck must not hold the shutdown.
  async onModuleDestroy(): Promise<void> {
    await this.stop()
  }

  // The shutdown calls it beside the other consumers; a second call does nothing
  async stop(): Promise<void> {
    this.closing = true
    const worker = this.worker
    this.worker = undefined
    if (worker === undefined) return
    await closeWorker(worker, this.redis.client, CLOSE_TIMEOUT_MS, 'delivery worker close')
  }

  // One attempt. Resolves when there is nothing more to do for the job and throws to have BullMQ
  // retry it. What it resolves with is kept by BullMQ as the result of the job and is how the sweep
  // of stale rows learns, when the row could not be written, whether the receiver has the event:
  // `delivered` (it answered 2xx) or `dropped` (the job ended without an attempt). Only that literal.
  async process(job: DeliveryJob, token?: string): Promise<DeliveryOutcome> {
    const parsed = DeliveryJobData.safeParse(job.data)
    // Retrying a job that is not a delivery would only fail again
    if (!parsed.success) throw new UnrecoverableError('The job is not a delivery')
    const { webhookId } = parsed.data
    if (this.dropAbandoned(job, parsed.data.deliveryId)) return 'dropped'

    // The breaker and the limit come first, so a job sent back costs no read of the database
    const ping = parsed.data.envelope.event === PING_EVENT
    const admission = this.breaker.admit(webhookId, { ping })
    if (!('pass' in admission)) return this.hold(job, token, parsed.data, admission.retryInMs)
    const { pass } = admission
    // A webhook that does not answer holds each of its requests for WEBHOOK_TIMEOUT_MS: without a
    // limit, its deliveries would take every slot of the worker and the other webhooks would wait
    if (!this.acquire(webhookId)) {
      pass.release()
      const base = deferDelayMs(this.countLimited(job.id))
      await this.moveBack(job, token, () => base + Math.random() * base)
      this.metrics.metrics.webhookDeliveries.inc({ result: 'deferred' })
      // BullMQ leaves the job in the delayed set, and the attempt does not count
      throw new DelayedError()
    }
    this.forgetLimited(job.id)
    try {
      return await this.attempt(job, parsed.data, pass)
    } catch (error: unknown) {
      // Nothing was sent and the receiver is not at fault: an attempt spent on our own database
      // would turn an outage into dead letters. Only the read of the webhook throws this far, since
      // the reads and writes of the row never fail a job.
      if (!isDatabaseUnavailable(error)) throw error
      // A qr or a pairing code is not kept waiting past its life: Redis would hold the credential for
      // as long as the outage lasts, and the receiver would get one that no longer works
      if (isExpiredCredential(parsed.data.envelope)) {
        await this.giveUp(parsed.data.deliveryId, EXPIRED_CREDENTIAL)
        return 'dropped'
      }
      await this.deferForDatabase(job, token)
      throw new DelayedError()
    } finally {
      pass.release()
      this.release(webhookId)
    }
  }

  // The times the limit had sent this job back before this one
  private countLimited(jobId: string | undefined): number {
    if (jobId === undefined) return 0
    const before = this.limited.get(jobId) ?? 0
    this.limited.set(jobId, before + 1)
    return before
  }

  private forgetLimited(jobId: string | undefined): void {
    if (jobId !== undefined) this.limited.delete(jobId)
  }

  // A delivery of a paused webhook waits in the queue, without spending an attempt. One that has
  // waited past WEBHOOK_BREAKER_MAX_HOLD_MS goes to the dead letters, but only when its row takes its
  // place: a job whose row is missing or cannot be written is the only copy of the event, and stays.
  private async hold(
    job: DeliveryJob,
    token: string | undefined,
    { deliveryId, envelope }: DeliveryJobData,
    retryInMs: number
  ): Promise<DeliveryOutcome> {
    this.forgetLimited(job.id)
    if (isExpiredCredential(envelope)) {
      await this.giveUp(deliveryId, EXPIRED_WHILE_PAUSED)
      return 'dropped'
    }
    const tooOld = Date.now() - job.timestamp > this.config.WEBHOOK_BREAKER_MAX_HOLD_MS
    if (tooOld && (await this.deadLetter(deliveryId, PAUSED_TOO_LONG))) return 'dropped'
    const jitter = this.config.WEBHOOK_BREAKER_COOLDOWN_MS * HOLD_JITTER
    await this.moveBack(job, token, () => {
      const wait = retryInMs + Math.random() * jitter
      // A credential comes back when its life ends, to be dropped then
      if (!REDACTED_EVENTS.includes(envelope.event)) return wait
      return Math.min(wait, credentialLifeMs(envelope) + 1)
    })
    throw new DelayedError()
  }

  // True when the row of the delivery says the job has nothing left to do: it is a dead letter now,
  // or it already was one or delivered (a write whose answer was lost)
  private async deadLetter(deliveryId: string, reason: string): Promise<boolean> {
    if (Date.now() < this.deadLettersAfter) return false
    try {
      if (await this.deliveries.failUnqueued(deliveryId, reason)) {
        this.drop(deliveryId, reason.toLowerCase())
        return true
      }
    } catch (error: unknown) {
      if (isDatabaseUnavailable(error)) {
        this.deadLettersAfter = Date.now() + DATABASE_DEFER_MS
        this.logDatabaseDown()
      } else {
        this.logger.error(`Delivery ${deliveryId} could not be marked failed: ${errorKind(error)}`)
      }
      return false
    }
    const row = await this.readDelivery(deliveryId)
    if (row === undefined || row.status === 'pending') return false
    this.drop(deliveryId, `its row is already ${row.status}`)
    return true
  }

  // Its add was given up and the delivery left as a dead letter, which a retry sends
  private dropAbandoned(job: DeliveryJob, deliveryId: string): boolean {
    if (job.id === undefined || !this.queue.takeAbandoned(job.id)) return false
    this.drop(deliveryId, 'its add was not confirmed and it is a dead letter')
    return true
  }

  private async deferForDatabase(job: DeliveryJob, token: string | undefined): Promise<void> {
    this.logDatabaseDown()
    await this.moveBack(job, token, () => DATABASE_DEFER_MS * (1 + Math.random()))
  }

  private logDatabaseDown(): void {
    const line = this.databaseDown.next()
    if (line === undefined) return
    const more = line.suppressed === 0 ? '' : ` (${line.suppressed} more since the last line)`
    this.logger.error(`The database cannot be reached; deliveries wait for it${more}`)
  }

  private async moveBack(
    job: DeliveryJob,
    token: string | undefined,
    delayMs: () => number
  ): Promise<void> {
    await retry(() => job.moveToDelayed(Date.now() + delayMs(), token), {
      attempts: MOVE_ATTEMPTS,
      baseDelayMs: MOVE_BACKOFF_MS,
      maxDelayMs: MOVE_BACKOFF_MAX_MS,
      shouldRetry: error => !this.closing && !isRefusedByQueue(error)
    })
  }

  private async attempt(
    job: DeliveryJob,
    data: DeliveryJobData,
    pass: BreakerPass
  ): Promise<DeliveryOutcome> {
    const { deliveryId, webhookId, envelope } = data
    const webhook = await this.readWebhook(webhookId)
    // The database answers: the next outage is logged at once
    this.databaseDown.reset()
    if (webhook === undefined) {
      this.breaker.reset(webhookId)
      this.drop(deliveryId, 'its webhook no longer exists')
      return 'dropped'
    }
    const row = await this.readDelivery(deliveryId)
    if (row !== undefined && row.webhookId !== webhookId) {
      this.drop(deliveryId, 'the delivery belongs to another webhook')
      return 'dropped'
    }
    if (row?.status === 'success') {
      this.drop(deliveryId, 'it was already delivered')
      return 'dropped'
    }
    // A disabled webhook receives nothing, but a ping: that is how a receiver is checked before it
    // is turned on. The delivery goes to the dead letters, so `retry-failed` sends it once enabled.
    if (!webhook.enabled && envelope.event !== PING_EVENT) {
      await this.giveUp(deliveryId, DISABLED)
      return 'dropped'
    }
    // Nor an event it stopped naming since the dispatch. This is what keeps a queued `qr` or `code`
    // from a URL set by a key that may only change a webhook once it no longer names them
    if (envelope.event !== PING_EVENT && !receivesEvent(webhook, envelope.event)) {
      await this.giveUp(deliveryId, NOT_SUBSCRIBED)
      return 'dropped'
    }
    if (carriesRedactedCredential(envelope.event, envelope.data)) {
      await this.giveUp(deliveryId, NO_CREDENTIAL)
      return 'dropped'
    }

    // A qr or a pairing code that waited past its life is of no use, and still a credential
    if (wasSentBack(job) && isExpiredCredential(envelope)) {
      await this.giveUp(deliveryId, EXPIRED_WHILE_WAITING)
      return 'dropped'
    }

    // Asked again: the time limit of the add can run out while the reads above are made
    if (this.dropAbandoned(job, deliveryId)) return 'dropped'

    const last = job.attemptsMade + 1 >= (job.opts.attempts ?? 1)
    const outcome = await this.send(webhook, deliveryId, envelope)
    if (outcome.delivered) {
      pass.succeeded()
      // The receiver has it: a row that cannot be written must not make the job run again
      await this.record(deliveryId, { status: 'success', statusCode: outcome.statusCode })
      this.metrics.metrics.webhookDeliveries.inc({ result: 'success' })
      return 'delivered'
    }
    pass.failed()
    await this.record(
      deliveryId,
      { status: last ? 'failed' : 'pending', statusCode: outcome.statusCode, error: outcome.error },
      row?.attempts
    )
    this.metrics.metrics.webhookDeliveries.inc({ result: last ? 'failed' : 'retry' })
    this.logger.warn(
      `Delivery ${deliveryId} to webhook ${webhookId} failed (${envelope.event}, attempt ${job.attemptsMade + 1}${last ? ', the last' : ''}): ${outcome.error}`
    )
    throw new DeliveryAttemptFailed(outcome.error)
  }

  private acquire(webhookId: string): boolean {
    const running = this.inFlight.get(webhookId) ?? 0
    if (running >= this.config.WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK) return false
    this.inFlight.set(webhookId, running + 1)
    return true
  }

  private release(webhookId: string): void {
    const running = (this.inFlight.get(webhookId) ?? 1) - 1
    if (running <= 0) this.inFlight.delete(webhookId)
    else this.inFlight.set(webhookId, running)
  }

  private async send(
    webhook: Webhook,
    deliveryId: string,
    envelope: DeliveryJobData['envelope']
  ): Promise<SendOutcome> {
    // The job and the stored copy were shaped at dispatch: `raw` and the media the webhook has given
    // up since then must not go out in a retry. The body is built once: the bytes that are signed are
    // the bytes that are sent
    const body = JSON.stringify(shapeForWebhook(envelope, payloadOptions(webhook, this.config)))
    const timestamp = Math.floor(Date.now() / 1000)
    const signed = {
      timestamp: String(timestamp),
      deliveryId,
      event: envelope.event,
      seq: String(envelope.seq)
    }
    const startedAt = performance.now()
    try {
      const { statusCode } = await postToPublicUrl(webhook.url, {
        policy: this.policy(),
        headers: {
          'content-type': 'application/json',
          'user-agent': this.userAgent,
          'x-gateway-event': signed.event,
          'x-gateway-delivery': signed.deliveryId,
          'x-gateway-seq': signed.seq,
          'x-gateway-timestamp': signed.timestamp,
          'x-gateway-signature': signWebhook(webhook.secret, timestamp, body),
          'x-gateway-signature-v2': signWebhookV2(webhook.secret, signed, body)
        },
        body,
        timeoutMs: this.config.WEBHOOK_TIMEOUT_MS
      })
      return isSuccess(statusCode)
        ? { delivered: true, statusCode }
        : { delivered: false, statusCode, error: `The receiver answered ${statusCode}` }
    } catch (error: unknown) {
      return { delivered: false, statusCode: null, error: this.describe(error) }
    } finally {
      this.metrics.metrics.webhookDurationSeconds.observe((performance.now() - startedAt) / 1000)
    }
  }

  // The failures the gateway knows carry a message made to be stored; anything else is a bug and
  // only its class is logged, because the message of an unknown error can echo the URL or the body
  private describe(error: unknown): string {
    if (error instanceof RequestFailedError || error instanceof ValidationError)
      return error.message
    this.logger.error(`Unexpected error while sending a delivery: ${errorKind(error)}`)
    return 'The delivery could not be sent'
  }

  private policy(): SsrfPolicy {
    return {
      privateHostAllowlist: this.config.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
      allowPrivate: this.config.ALLOW_PRIVATE_WEBHOOK_TARGETS
    }
  }

  // Undefined when the webhook is gone. Any other failure (the database) is thrown: the attempt
  // counts and BullMQ tries again.
  private async readWebhook(id: string): Promise<Webhook | undefined> {
    try {
      return await this.webhooks.require(id)
    } catch (error: unknown) {
      if (error instanceof NotFoundError) return undefined
      throw error
    }
  }

  // Undefined when the row is not there (it could not be stored) or cannot be read: that does not
  // stop the delivery, because the receiver must not miss an event for the sake of the log
  private async readDelivery(deliveryId: string): Promise<WebhookDelivery | undefined> {
    try {
      return (await this.deliveries.findById(deliveryId)) ?? undefined
    } catch {
      return undefined
    }
  }

  private drop(deliveryId: string, reason: string): void {
    this.metrics.metrics.webhookDeliveries.inc({ result: 'dropped' })
    this.logger.log(`Delivery ${deliveryId} dropped: ${reason}`)
  }

  // The job ends without an attempt, and the delivery is left where `retry` can pick it up
  private async giveUp(deliveryId: string, reason: string): Promise<void> {
    this.drop(deliveryId, reason.toLowerCase())
    try {
      await this.deliveries.failUnqueued(deliveryId, reason)
    } catch (error: unknown) {
      this.logger.error(`Delivery ${deliveryId} could not be marked failed: ${errorKind(error)}`)
    }
  }

  // Writes the result of an attempt, again after a failure of the database that waiting can cure.
  // A write that can run twice without counting twice is repeated even when the connection dropped
  // with its outcome unknown: a success (a delivered row never changes again), and a failure bound to
  // the attempts the row had before it. A failure of a row that could not be read is repeated only
  // when the write was certainly not made. It never throws: the receiver has the event (or the
  // attempt is already counted by the queue), so a row that cannot be written must not make the job
  // run again; the retention sweep settles it.
  private async record(
    deliveryId: string,
    attempt: DeliveryAttempt,
    attemptsBefore?: number
  ): Promise<void> {
    const repeatable = attempt.status === 'success' || attemptsBefore !== undefined
    const curable = repeatable ? isTransientDbError : isRetrySafeDbError
    const startedAt = performance.now()
    try {
      await retry(
        async tried => {
          const written = await this.deliveries.recordAttempt(
            deliveryId,
            attempt,
            new Date(),
            attemptsBefore
          )
          // On a repeat it only means the earlier try had made it
          if (!written && tried === 1 && attemptsBefore !== undefined) {
            this.logger.warn(
              `The attempt of delivery ${deliveryId} was not written over a row that changed`
            )
          }
        },
        {
          attempts: RECORD_ATTEMPTS,
          baseDelayMs: RECORD_BACKOFF_MS,
          maxDelayMs: RECORD_BACKOFF_MAX_MS,
          shouldRetry: (error, tried) =>
            (!this.closing || tried < RECORD_ATTEMPTS_CLOSING) &&
            performance.now() - startedAt < RECORD_BUDGET_MS &&
            curable(error)
        }
      )
    } catch (error: unknown) {
      this.logger.error(
        `The attempt of delivery ${deliveryId} could not be recorded: ${errorKind(error)}`
      )
    }
  }

  private async onFailed(job: Job | undefined, error: Error): Promise<void> {
    if (job === undefined) return
    if (job.attemptsMade < (job.opts.attempts ?? 1)) return
    const parsed = DeliveryJobData.safeParse(job.data)
    if (!parsed.success) return
    this.logger.warn(
      `Delivery ${parsed.data.deliveryId} was given up by the queue: ${errorKind(error)}`
    )
    try {
      // Only a delivery still pending changes: one the last attempt already recorded stays as it is
      await this.deliveries.failUnqueued(parsed.data.deliveryId, NOT_COMPLETED)
    } catch (failure: unknown) {
      this.logger.error(
        `Delivery ${parsed.data.deliveryId} could not be marked failed: ${errorKind(failure)}`
      )
    }
  }
}

// BullMQ numbers the refusals of its own scripts (the job is gone, its lock is lost, it is no
// longer active): asking again gets the same answer. A failure of Redis carries no number.
const isRefusedByQueue = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && typeof error.code === 'number'

const errorKind = (error: unknown): string => (error instanceof Error ? error.name : typeof error)
