import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common'
import { Queue } from 'bullmq'

import { withTimeout } from '../common/lib/timeout.js'
import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'
import { closeQueue } from '../infra/redis/bullmq-close.js'
import { RedisService } from '../infra/redis/redis.service.js'
import type { EventEnvelope } from '../types/events.js'

import type { DeliveryEnvelope } from './delivery-queue.service.js'

// Events whose webhooks are not known yet, because the list could not be read (Postgres is down and
// it is not in memory). A queue of its own: one worker takes them in the order they came, and the
// wait for the database holds nothing else back.
export const HELD_QUEUE_NAME = 'webhook-held-events'
const HOLD_JOB_NAME = 'hold'
// A job that failed for something other than the outage stays this long, for the queue dashboard
const FAILED_KEPT_SECONDS = 86400
const FAILED_KEPT_MAX = 1000

export type HoldOutcome = 'held' | 'full'

// The whole event, before any webhook shaped it: it goes to Redis as the delivery jobs do, and the
// dispatcher shapes it for each webhook once it can read them
@Injectable()
export class HeldEventQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(HeldEventQueueService.name)
  // Opened by the first use, so building the module touches no Redis
  private queue: Queue<DeliveryEnvelope> | undefined
  // Holds counted and not yet added: events held at the same moment must not pass the limit together
  private adding = 0

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RedisService) private readonly redis: RedisService
  ) {}

  // `full` when WEBHOOK_HELD_EVENTS_MAX events already wait: Redis also holds the sends and the
  // deliveries, and an outage with no end must not fill it. Throws when Redis does not take the job.
  async hold(event: EventEnvelope): Promise<HoldOutcome> {
    // An add would wait in the offline queue of the connection, with nobody left to hear of it
    if (this.redis.client.status !== 'ready') {
      throw new Error('The held event queue (Redis) is not connected')
    }
    // An add that is not confirmed in time is not withdrawn: if it lands, the event is not lost
    return withTimeout(this.add(event), this.config.SEND_ENQUEUE_TIMEOUT_MS, 'held event add')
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
    const waiting = await queue.getJobCountByTypes('waiting', 'delayed', 'active')
    if (waiting + this.adding >= this.config.WEBHOOK_HELD_EVENTS_MAX) return 'full'
    this.adding += 1
    try {
      // The data of an event is a DTO, so it is JSON; the schema of the queue says so, the types do not
      await queue.add(HOLD_JOB_NAME, event as unknown as DeliveryEnvelope, {
        attempts: this.config.WEBHOOK_MAX_ATTEMPTS,
        backoff: { type: 'exponential', delay: this.config.WEBHOOK_BACKOFF_MS },
        removeOnComplete: true,
        removeOnFail: { age: FAILED_KEPT_SECONDS, count: FAILED_KEPT_MAX }
      })
    } finally {
      this.adding -= 1
    }
    return 'held'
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
