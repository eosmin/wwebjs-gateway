import type { AppConfig } from '../config/env.schema.js'
import type { RedisService } from '../infra/redis/redis.service.js'
import type { EventEnvelope } from '../types/events.js'

import { HeldEventQueueService } from './held-event-queue.service.js'

const queue = {
  add: jest.fn<Promise<void>, [string, unknown, unknown]>(() => Promise.resolve()),
  getJobCountByTypes: jest.fn<Promise<number>, string[]>(() => Promise.resolve(0)),
  clean: jest.fn(() => Promise.resolve([])),
  rateLimit: jest.fn(() => Promise.resolve()),
  close: jest.fn(() => Promise.resolve()),
  on: jest.fn()
}

jest.mock('bullmq', () => ({ Queue: jest.fn(() => queue) }))

const EVENT = { id: 'evt_1', event: 'message', sessionId: 'main', seq: 1 } as EventEnvelope

function setup(status = 'ready') {
  jest.clearAllMocks()
  return new HeldEventQueueService(
    {
      WEBHOOK_HELD_EVENTS_MAX: 2,
      WEBHOOK_MAX_ATTEMPTS: 7,
      WEBHOOK_BACKOFF_MS: 1500,
      SEND_ENQUEUE_TIMEOUT_MS: 5000
    } as AppConfig,
    { client: { status } } as unknown as RedisService
  )
}

describe('HeldEventQueueService', () => {
  it('keeps the whole event as a job that leaves nothing behind once done', async () => {
    const service = setup()
    await expect(service.hold(EVENT)).resolves.toBe('held')
    expect(queue.add).toHaveBeenCalledWith('hold', EVENT, {
      attempts: 7,
      backoff: { type: 'exponential', delay: 1500 },
      removeOnComplete: true,
      removeOnFail: { age: 86400, count: 1000 }
    })
  })

  it('takes no more than WEBHOOK_HELD_EVENTS_MAX events', async () => {
    const service = setup()
    queue.getJobCountByTypes.mockResolvedValueOnce(2)
    await expect(service.hold(EVENT)).resolves.toBe('full')
    expect(queue.add).not.toHaveBeenCalled()
  })

  it('does not let events held at the same moment pass the limit together', async () => {
    const service = setup()
    queue.getJobCountByTypes.mockResolvedValue(1)
    const outcomes = await Promise.all([service.hold(EVENT), service.hold(EVENT)])
    expect(outcomes.sort()).toEqual(['full', 'held'])
    expect(queue.add).toHaveBeenCalledTimes(1)
    queue.getJobCountByTypes.mockResolvedValue(0)
  })

  // BullMQ trims by age only when another job fails, which can be never
  it('removes the failed events that are a day old', async () => {
    const service = setup()
    await service.purgeFailed()
    expect(queue.clean).toHaveBeenCalledWith(86_400_000, 1000, 'failed')
  })

  it('refuses at once while Redis is not connected', async () => {
    await expect(setup('reconnecting').hold(EVENT)).rejects.toThrow('not connected')
    expect(queue.add).not.toHaveBeenCalled()
  })

  it('gives up on an add that is not confirmed in time', async () => {
    jest.useFakeTimers()
    try {
      const service = setup()
      queue.add.mockReturnValueOnce(new Promise(() => undefined))
      const outcome = service.hold(EVENT).catch((error: unknown) => error)
      await jest.advanceTimersByTimeAsync(5000)
      expect(await outcome).toMatchObject({ code: 'WHATSAPP_TIMEOUT' })
    } finally {
      jest.useRealTimers()
    }
  })

  it('rests the queue and closes it with the module', async () => {
    const service = setup()
    await service.pause(5000)
    expect(queue.rateLimit).toHaveBeenCalledWith(5000)
    await service.onModuleDestroy()
    expect(queue.close).toHaveBeenCalledTimes(1)
  })
})
