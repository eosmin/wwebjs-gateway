import { randomUUID } from 'node:crypto'

import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { type JobType, Queue } from 'bullmq'

import { LogThrottle } from '../common/lib/log-throttle.js'
import { withTimeout } from '../common/lib/timeout.js'
import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'
import { closeQueue } from '../infra/redis/bullmq-close.js'
import { RedisService } from '../infra/redis/redis.service.js'
import type { EventEnvelope } from '../types/events.js'

import { DeliveryLedger, reconcileLedger } from './delivery-ledger.js'
import type { DeliveryEnvelope } from './delivery-queue.service.js'

// Events whose webhooks are not known yet, because the list could not be read (Postgres is down and
// it is not in memory). A queue of its own: one worker takes them in the order they came, and the
// wait for the database holds nothing else back.
export const HELD_QUEUE_NAME = 'webhook-held-events'
const HOLD_JOB_NAME = 'hold'
// A job that failed for something other than the outage stays this long, for the queue dashboard
const FAILED_KEPT_SECONDS = 86400
const FAILED_KEPT_MAX = 1000
// Every state in which a held event takes memory of Redis: a completed one leaves at once
const STORED_STATES: JobType[] = ['active', 'waiting', 'delayed', 'failed']
// A refusal is decided on a read of Redis at most this old, and a read that failed is not repeated
// sooner
const REREAD_MIN_MS = 1000
// How long a hold waits for a read: the rest of its time, and of a shutdown, is for the add
const READ_WAIT_MS = 1000
const READ_LOG_INTERVAL_MS = 30_000

export type HoldOutcome = 'held' | 'full'

// The whole event, before any webhook shaped it: it goes to Redis as the delivery jobs do, and the
// dispatcher shapes it for each webhook once it can read them
// An event the gateway publishes can take this much (the replay of the sockets keeps up to it)
const MIN_USEFUL_BYTES = 256 * 1024

@Injectable()
export class HeldEventQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(HeldEventQueueService.name)
  // Opened by the first use, so building the module touches no Redis
  private queue: Queue<DeliveryEnvelope> | undefined
  // Jobs counted whose add has not answered: events held at the same moment must not pass a limit
  // together
  private readonly adding = new Set<string>()
  // The bytes of the held events, the failed ones included
  private readonly ledger = new DeliveryLedger()
  private reading: Promise<void> | undefined
  private readonly unreadable = new LogThrottle(READ_LOG_INTERVAL_MS)
  private loaded = false
  private triedAt = 0

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RedisService) private readonly redis: RedisService
  ) {}

  // A limit that cannot hold an ordinary event loses every event of an outage, and nothing else
  // would say so before the outage
  onModuleInit(): void {
    if (this.config.WEBHOOK_HELD_EVENTS_MAX_BYTES < MIN_USEFUL_BYTES) {
      this.logger.warn(
        `WEBHOOK_HELD_EVENTS_MAX_BYTES (${this.config.WEBHOOK_HELD_EVENTS_MAX_BYTES}) is below ${MIN_USEFUL_BYTES} bytes, the size of a large event: events that do not fit are lost while the webhooks cannot be read.`
      )
    }
  }

  // `full` when WEBHOOK_HELD_EVENTS_MAX events already wait, or this one does not fit in
  // WEBHOOK_HELD_EVENTS_MAX_BYTES: Redis also holds the sends and the deliveries, and an outage with
  // no end must not fill it. Throws when Redis does not take the job.
  async hold(event: EventEnvelope): Promise<HoldOutcome> {
    // An add would wait in the offline queue of the connection, with nobody left to hear of it
    if (this.redis.client.status !== 'ready') {
      throw new Error('The held event queue (Redis) is not connected')
    }
    // An add that is not confirmed in time is not withdrawn: if it lands, the event is not lost
    return withTimeout(this.add(event), this.config.SEND_ENQUEUE_TIMEOUT_MS, 'held event add')
  }

  // A held event that left the queue: its room is free at once, with no read of Redis
  release(jobId: string): void {
    this.ledger.remove(jobId)
  }

  // The failed events older than a day. BullMQ trims by age only when another job of the queue
  // fails, which here can be never, and a held event carries the messages and their numbers.
  async purgeFailed(): Promise<void> {
    if (this.redis.client.status !== 'ready') return
    await this.open().clean(FAILED_KEPT_SECONDS * 1000, FAILED_KEPT_MAX, 'failed')
  }

  // No held event is taken for this long: the database is not back, and the others would find the same
  async pause(ms: number): Promise<void> {
    await this.open().rateLimit(ms)
  }

  // For the queue dashboard (Bull Board), as the delivery queue does
  watchQueues(listener: (queues: Queue[]) => void): () => void {
    listener([this.open()])
    return () => undefined
  }

  // Before Redis closes
  async onModuleDestroy(): Promise<void> {
    const queue = this.queue
    this.queue = undefined
    if (queue !== undefined) await closeQueue(queue, this.redis.client, 'held event queue close')
  }

  private async add(event: EventEnvelope): Promise<HoldOutcome> {
    const queue = this.open()
    const job = { webhookId: undefined, bytes: Buffer.byteLength(JSON.stringify(event)) }
    const late = this.mustRead(job.bytes) && !(await this.readStored())
    let waiting = await queue.getJobCountByTypes('waiting', 'delayed', 'active')
    // Others may have taken the room while this one waited: not refused without a read that is due
    // One wait for a read that is late: the rest of the time of the hold is for the add
    if (!late && !this.fits(job.bytes) && this.mustRead(job.bytes)) {
      await this.readStored()
      waiting = await queue.getJobCountByTypes('waiting', 'delayed', 'active')
    }
    // Decided and reserved in one turn, after the last wait
    if (waiting + this.adding.size >= this.config.WEBHOOK_HELD_EVENTS_MAX) return 'full'
    if (!this.fits(job.bytes)) return 'full'
    const jobId = randomUUID()
    this.adding.add(jobId)
    this.ledger.add(jobId, job)
    try {
      // The data of an event is a DTO, so it is JSON; the schema of the queue says so, the types do not
      await queue.add(HOLD_JOB_NAME, event as unknown as DeliveryEnvelope, {
        jobId,
        attempts: this.config.WEBHOOK_MAX_ATTEMPTS,
        backoff: { type: 'exponential', delay: this.config.WEBHOOK_BACKOFF_MS },
        removeOnComplete: true,
        removeOnFail: { age: FAILED_KEPT_SECONDS, count: FAILED_KEPT_MAX }
      })
    } catch (error: unknown) {
      this.ledger.remove(jobId)
      throw error
    } finally {
      this.adding.delete(jobId)
    }
    return 'held'
  }

  private fits(bytes: number): boolean {
    const total = this.config.WEBHOOK_HELD_EVENTS_MAX_BYTES
    return this.ledger.fits({ webhookId: undefined, bytes }, { perWebhook: total, total })
  }

  // Before the first hold after a start, and before one is refused. A read in flight is always
  // waited for: its answer is the one that counts
  private mustRead(bytes: number): boolean {
    if (this.loaded && this.fits(bytes)) return false
    return this.reading !== undefined || Date.now() - this.triedAt >= REREAD_MIN_MS
  }

  // Never rejects: a held event is the only copy, so after a read that fails or does not answer in
  // time the decision is made on what the ledger knows; before the first read that works, that is only
  // what this process added. A read that is late goes on and counts for the holds that follow
  // False when the read did not answer in time
  private async readStored(): Promise<boolean> {
    if (this.reading === undefined) {
      this.triedAt = Date.now()
      this.reading = reconcileLedger(this.ledger, {
        queue: this.open(),
        redis: this.redis.client,
        states: STORED_STATES,
        adding: this.adding,
        webhookIdOf: () => undefined
      })
        .then(
          () => {
            this.loaded = true
          },
          (error: unknown) => {
            this.warnUnread(error)
          }
        )
        .finally(() => {
          this.reading = undefined
        })
    }
    const wait = Math.min(READ_WAIT_MS, this.config.SEND_ENQUEUE_TIMEOUT_MS / 2)
    try {
      await withTimeout(this.reading, wait, 'held event size read')
    } catch (error: unknown) {
      this.warnUnread(error)
      return false
    }
    return true
  }

  private warnUnread(error: unknown): void {
    const line = this.unreadable.next()
    if (line === undefined) return
    const kind = error instanceof Error ? error.name : typeof error
    this.logger.warn(`The size of the held events could not be read: ${kind}`)
  }

  private open(): Queue<DeliveryEnvelope> {
    if (this.queue === undefined) {
      this.queue = new Queue<DeliveryEnvelope>(HELD_QUEUE_NAME, { connection: this.redis.client })
      // Without a listener an error of the connection would be thrown as an uncaught exception
      this.queue.on('error', error => {
        this.logger.error(`Held event queue error: ${error.message}`)
      })
    }
    return this.queue
  }
}
