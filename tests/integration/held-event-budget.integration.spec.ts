import { Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'

import type { AppConfig } from '../../src/config/env.schema.js'
import { MetricsService } from '../../src/infra/metrics/metrics.service.js'
import type { RedisService } from '../../src/infra/redis/redis.service.js'
import {
  HELD_QUEUE_NAME,
  HeldEventQueueService
} from '../../src/services/held-event-queue.service.js'
import { HeldEventProcessor } from '../../src/services/held-event.processor.js'
import type { WebhookDispatcherService } from '../../src/services/webhook-dispatcher.service.js'
import type { EventEnvelope } from '../../src/types/events.js'
import { REAL_ENV } from '../helpers/env.js'

const event: EventEnvelope<'message'> = {
  id: 'evt_budget',
  event: 'message',
  sessionId: 'main',
  seq: 1,
  timestamp: '2026-01-01T00:00:00.000Z',
  data: { body: 'x'.repeat(4096) } as unknown as EventEnvelope<'message'>['data']
}
const BYTES = Buffer.byteLength(JSON.stringify(event))

// The byte budget of the held events over a real Redis and real BullMQ jobs: what already waits is
// measured in Redis (paused and failed jobs included), and a job that ends gives its room back
describe('HeldEventQueueService byte budget (integration)', () => {
  let redis: Redis | undefined
  let queue: Queue | undefined
  const services: HeldEventQueueService[] = []

  const get = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('the suite did not start')
    return value
  }
  const service = (events: number): HeldEventQueueService => {
    const made = new HeldEventQueueService(
      {
        WEBHOOK_HELD_EVENTS_MAX: 100,
        WEBHOOK_HELD_EVENTS_MAX_BYTES: BYTES * events,
        WEBHOOK_MAX_ATTEMPTS: 1,
        WEBHOOK_BACKOFF_MS: 10,
        SEND_ENQUEUE_TIMEOUT_MS: 5000
      } as AppConfig,
      { client: get(redis) } as unknown as RedisService
    )
    services.push(made)
    return made
  }
  const until = async (done: () => Promise<boolean>, what: string): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await done()) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  beforeAll(() => {
    const { REDIS_URL } = REAL_ENV
    if (REDIS_URL === undefined) throw new Error('REDIS_URL is required by the integration suites')
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
    queue = new Queue(HELD_QUEUE_NAME, { connection: redis })
  })

  beforeEach(async () => {
    await get(queue).obliterate({ force: true })
  })

  afterAll(async () => {
    try {
      await queue?.obliterate({ force: true })
    } finally {
      for (const made of services) await made.onModuleDestroy()
      await queue?.close()
      await redis?.quit()
    }
  })

  it('counts after a start what waits in a paused queue', async () => {
    await get(queue).pause()
    const before = service(2)
    await expect(before.hold(event)).resolves.toBe('held')
    await expect(before.hold(event)).resolves.toBe('held')
    await expect(service(2).hold(event)).resolves.toBe('full')
    await expect(service(3).hold(event)).resolves.toBe('held')
  })

  it('counts a held event that gave up and is still kept', async () => {
    await expect(service(1).hold(event)).resolves.toBe('held')
    const worker = new Worker(HELD_QUEUE_NAME, () => Promise.reject(new Error('gave up')), {
      connection: get(redis)
    })
    try {
      await until(async () => (await get(queue).getFailedCount()) === 1, 'the failure')
    } finally {
      await worker.close()
    }
    await expect(service(1).hold(event)).resolves.toBe('full')
  })

  // Within the second in which a refusal would not read Redis again: only the worker can have told
  it('gets the room back as soon as the worker is done with the event', async () => {
    const held = service(1)
    const processor = new HeldEventProcessor(
      { client: get(redis) } as unknown as RedisService,
      held,
      { fanOut: () => Promise.resolve('done') } as unknown as WebhookDispatcherService,
      new MetricsService()
    )
    const release = jest.spyOn(held, 'release')
    await expect(held.hold(event)).resolves.toBe('held')
    const reads = jest.spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      processor.onModuleInit()
      await until(() => Promise.resolve(release.mock.calls.length > 0), 'the release')
      await expect(held.hold(event)).resolves.toBe('held')
    } finally {
      reads.mockRestore()
      await processor.stop()
    }
  })
})
