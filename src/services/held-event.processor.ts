import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { type Job, UnrecoverableError, Worker } from 'bullmq'

import { LogThrottle } from '../common/lib/log-throttle.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import { closeWorker } from '../infra/redis/bullmq-close.js'
import { RedisService } from '../infra/redis/redis.service.js'
import type { EventEnvelope } from '../types/events.js'

import { DeliveryEnvelope } from './delivery-queue.service.js'
import { HELD_QUEUE_NAME, HeldEventQueueService } from './held-event-queue.service.js'
import { WebhookDispatcherService } from './webhook-dispatcher.service.js'

// How long the queue rests after it found the database still down
export const HELD_RETRY_MS = 5000
const LOG_INTERVAL_MS = 30_000
const LOCK_MS = 30_000
// Short: a held event in hand is found again after a restart, and the shutdown has others to close
const CLOSE_TIMEOUT_MS = 3000
const PURGE_INTERVAL_MS = 3_600_000
// A process that dies with a held event in hand must find it again, however often that happens
const MAX_STALLED = 10
// BullMQ only honors a pause of the queue on a worker that has a limiter; this one never limits
const LIMITER = { max: 1000, duration: 1000 }

export type HeldJob = Pick<Job, 'data'>
export type FailedHeldJob = Pick<Job, 'id' | 'data' | 'attemptsMade' | 'opts'>

// Gives the held events to their webhooks once the list of webhooks can be read again. One at a
// time and in the order they were held: the first one to find the database down puts the whole queue
// to rest, so an outage costs one read per interval and no attempt of any event.
@Injectable()
export class HeldEventProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HeldEventProcessor.name)
  private readonly databaseDown = new LogThrottle(LOG_INTERVAL_MS)
  private worker: Worker | undefined
  private purging: NodeJS.Timeout | undefined

  constructor(
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(HeldEventQueueService) private readonly queue: HeldEventQueueService,
    @Inject(WebhookDispatcherService) private readonly dispatcher: WebhookDispatcherService,
    @Inject(MetricsService) private readonly metrics: MetricsService
  ) {}

  onModuleInit(): void {
    const worker = new Worker(HELD_QUEUE_NAME, job => this.process(job), {
      connection: this.redis.client,
      concurrency: 1,
      limiter: LIMITER,
      lockDuration: LOCK_MS,
      maxStalledCount: MAX_STALLED
    })
    worker.on('completed', job => {
      if (job.id !== undefined) this.queue.release(job.id)
    })
    worker.on('failed', (job, error) => {
      this.onFailed(job, error)
    })
    // Without a listener an error of the connection would be thrown as an uncaught exception
    worker.on('error', error => {
      this.logger.error(`Held event worker error: ${error.message}`)
    })
    this.worker = worker
    this.purge()
    this.purging = setInterval(() => {
      this.purge()
    }, PURGE_INTERVAL_MS)
    this.purging.unref()
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop()
  }

  // The shutdown calls it before Nest closes the queues this worker fills; a second call does nothing
  async stop(): Promise<void> {
    clearInterval(this.purging)
    const worker = this.worker
    this.worker = undefined
    if (worker === undefined) return
    await closeWorker(worker, this.redis.client, CLOSE_TIMEOUT_MS, 'held event worker close')
  }

  async process(job: HeldJob): Promise<void> {
    const parsed = DeliveryEnvelope.safeParse(job.data)
    // Retrying a job that is not an event would only fail again
    if (!parsed.success) throw new UnrecoverableError('The job is not an event')
    // What `hold` put in: the schema checks the shape, the event types cannot be checked at run time
    const outcome = await this.dispatcher.fanOut(parsed.data as unknown as EventEnvelope)
    if (outcome === 'done') {
      this.databaseDown.reset()
      return
    }
    const line = this.databaseDown.next()
    if (line !== undefined) {
      this.logger.error(`The webhooks cannot be read; held events wait (${outcome.unread})`)
    }
    await this.queue.pause(HELD_RETRY_MS)
    // BullMQ puts the job back at the head of the queue, and the attempt does not count
    throw Worker.RateLimitError()
  }

  // A held event the queue gave up: it reaches no more webhooks. On its last attempt, or before it
  // when BullMQ will not run it again (it stalled too often, or it is not an event)
  onFailed(job: FailedHeldJob | undefined, error: Error): void {
    if (job === undefined) return
    const final =
      error.name === UnrecoverableError.name || job.attemptsMade >= (job.opts.attempts ?? 1)
    if (!final) return
    this.metrics.metrics.webhookDeliveries.inc({ result: 'not_queued' })
    const parsed = DeliveryEnvelope.safeParse(job.data)
    const what = parsed.success
      ? `${parsed.data.event}, session ${parsed.data.sessionId}, seq ${parsed.data.seq}`
      : `job ${job.id ?? 'unknown'}`
    this.logger.error(`A held event was given up (${what}): ${error.name}`)
  }

  private purge(): void {
    void this.queue.purgeFailed().catch((error: unknown) => {
      const kind = error instanceof Error ? error.name : typeof error
      this.logger.warn(`Old failed held events could not be removed: ${kind}`)
    })
  }
}
