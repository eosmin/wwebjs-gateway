import { Logger } from '@nestjs/common'
import { RateLimitError, UnrecoverableError } from 'bullmq'

import { MetricsService } from '../infra/metrics/metrics.service.js'
import type { RedisService } from '../infra/redis/redis.service.js'

import type { HeldEventQueueService } from './held-event-queue.service.js'
import { HELD_RETRY_MS, HeldEventProcessor } from './held-event.processor.js'
import type { FanOutOutcome, WebhookDispatcherService } from './webhook-dispatcher.service.js'

const EVENT = {
  id: 'evt_1',
  event: 'message',
  sessionId: 'main',
  seq: 4,
  timestamp: '2026-01-01T00:00:00.000Z',
  data: { id: 'm1', body: 'hello' }
}

function setup() {
  const fanOut = jest.fn((_event: unknown) => Promise.resolve<FanOutOutcome>('done'))
  const pause = jest.fn((_ms: number) => Promise.resolve())
  const metrics = new MetricsService()
  const processor = new HeldEventProcessor(
    {} as RedisService,
    { pause } as unknown as HeldEventQueueService,
    { fanOut } as unknown as WebhookDispatcherService,
    metrics
  )
  const lost = async (): Promise<number> => {
    const { values } = await metrics.metrics.webhookDeliveries.get()
    return values.find(item => item.labels.result === 'not_queued')?.value ?? 0
  }
  return { processor, fanOut, pause, lost }
}

describe('HeldEventProcessor', () => {
  let error: jest.SpiedFunction<Logger['error']>
  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation()
  })
  afterEach(() => jest.restoreAllMocks())

  it('gives the held event to its webhooks', async () => {
    const ctx = setup()
    await expect(ctx.processor.process({ data: EVENT })).resolves.toBeUndefined()
    expect(ctx.fanOut).toHaveBeenCalledWith(EVENT)
    expect(ctx.pause).not.toHaveBeenCalled()
  })

  it('rests the queue while the list cannot be read, without spending an attempt', async () => {
    const ctx = setup()
    ctx.fanOut.mockResolvedValue({ unread: 'DatabaseDownError' })
    await expect(ctx.processor.process({ data: EVENT })).rejects.toThrow(RateLimitError)
    await expect(ctx.processor.process({ data: EVENT })).rejects.toThrow(RateLimitError)
    expect(ctx.pause).toHaveBeenCalledWith(HELD_RETRY_MS)
    // An outage is one line per interval, not one per try
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('lets any other failure count as an attempt', async () => {
    const ctx = setup()
    ctx.fanOut.mockRejectedValue(new Error('bug'))
    await expect(ctx.processor.process({ data: EVENT })).rejects.toThrow('bug')
    expect(ctx.pause).not.toHaveBeenCalled()
  })

  it('gives up at once on a job that is not an event', async () => {
    const ctx = setup()
    await expect(ctx.processor.process({ data: { nonsense: true } })).rejects.toThrow(
      UnrecoverableError
    )
    expect(ctx.fanOut).not.toHaveBeenCalled()
  })

  // BullMQ gives a job up before its last attempt when it stalled too often, or cannot be retried
  it.each([
    ['its last attempt', { attemptsMade: 3 }, new Error('x'), 1],
    ['an error nothing retries', { attemptsMade: 1 }, new UnrecoverableError('stalled'), 1],
    ['an attempt with more to come', { attemptsMade: 1 }, new Error('x'), 0]
  ])('counts and logs a job given up after %s', async (_name, job, failure, lost) => {
    const ctx = setup()
    ctx.processor.onFailed({ id: '7', data: EVENT, opts: { attempts: 3 }, ...job }, failure)
    expect(await ctx.lost()).toBe(lost)
    expect(error).toHaveBeenCalledTimes(lost)
    expect(JSON.stringify(error.mock.calls)).not.toContain('hello')
  })

  it('counts a given up job whose data it cannot read', async () => {
    const ctx = setup()
    const job = { id: '7', data: {}, opts: {}, attemptsMade: 1 }
    ctx.processor.onFailed(job, new UnrecoverableError('not an event'))
    expect(await ctx.lost()).toBe(1)
  })

  it('stops without a worker to stop', async () => {
    await expect(setup().processor.stop()).resolves.toBeUndefined()
  })
})
