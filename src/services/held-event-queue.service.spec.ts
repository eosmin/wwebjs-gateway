import { Logger } from '@nestjs/common'

import type { AppConfig } from '../config/env.schema.js'
import type { RedisService } from '../infra/redis/redis.service.js'
import type { EventEnvelope } from '../types/events.js'

import { HeldEventQueueService } from './held-event-queue.service.js'

// What the fake Redis holds: the state and the bytes of the data of each job, by id
const stored = new Map<string, { state: string; bytes: number }>()
const put = (_name: string, data: unknown, options: unknown): Promise<void> => {
  const { jobId } = options as { jobId: string }
  stored.set(jobId, { state: 'waiting', bytes: Buffer.byteLength(JSON.stringify(data)) })
  return Promise.resolve()
}
const read = (types: string[]): Promise<string[]> =>
  Promise.resolve([...stored].filter(([, job]) => types.includes(job.state)).map(([id]) => id))

const queue = {
  add: jest.fn<Promise<void>, [string, unknown, unknown]>(put),
  getRanges: jest.fn(read),
  toKey: (id: string) => id,
  getJobCountByTypes: jest.fn<Promise<number>, string[]>(() => Promise.resolve(0)),
  clean: jest.fn(() => Promise.resolve([])),
  rateLimit: jest.fn(() => Promise.resolve()),
  close: jest.fn(() => Promise.resolve()),
  on: jest.fn()
}

jest.mock('bullmq', () => ({ Queue: jest.fn(() => queue) }))

const EVENT = { id: 'evt_1', event: 'message', sessionId: 'main', seq: 1 } as EventEnvelope

function pipeline() {
  const asked: string[] = []
  return {
    hstrlen: (key: string) => asked.push(key),
    exec: () => Promise.resolve(asked.map(key => [null, stored.get(key)?.bytes ?? 0]))
  }
}

const sized = (body: number): EventEnvelope =>
  ({ ...EVENT, data: { body: 'x'.repeat(body) } }) as unknown as EventEnvelope
const BYTES = Buffer.byteLength(JSON.stringify(sized(1000)))

function setup(status = 'ready', limits: { count?: number; bytes?: number } = {}) {
  jest.clearAllMocks()
  queue.add.mockImplementation(put)
  queue.getRanges.mockImplementation(read)
  return new HeldEventQueueService(
    {
      WEBHOOK_HELD_EVENTS_MAX: limits.count ?? 2,
      WEBHOOK_HELD_EVENTS_MAX_BYTES: limits.bytes ?? 1_000_000,
      WEBHOOK_MAX_ATTEMPTS: 7,
      WEBHOOK_BACKOFF_MS: 1500,
      SEND_ENQUEUE_TIMEOUT_MS: 5000
    } as AppConfig,
    { client: { status, pipeline } } as unknown as RedisService
  )
}

// The id the service gave to the nth job it added
const idOf = (call: number): string => {
  const options = queue.add.mock.calls[call]?.[2] as { jobId: string } | undefined
  if (options === undefined) throw new Error('no such add')
  return options.jobId
}

describe('the start of HeldEventQueueService', () => {
  afterEach(() => jest.restoreAllMocks())

  it('warns when the byte limit cannot hold an ordinary event', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    setup('ready', { bytes: 1000 }).onModuleInit()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('WEBHOOK_HELD_EVENTS_MAX_BYTES')
  })

  it('warns just under 256 KiB and not at it', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    setup('ready', { bytes: 262_143 }).onModuleInit()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockClear()
    setup('ready', { bytes: 262_144 }).onModuleInit()
    expect(warn).not.toHaveBeenCalled()
  })

  it('says nothing for a limit that holds one', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    setup('ready', { bytes: 1_000_000 }).onModuleInit()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('HeldEventQueueService', () => {
  beforeEach(() => {
    stored.clear()
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('keeps the whole event as a job that leaves nothing behind once done', async () => {
    const service = setup()
    await expect(service.hold(EVENT)).resolves.toBe('held')
    expect(queue.add).toHaveBeenCalledWith('hold', EVENT, {
      jobId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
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

  describe('byte budget', () => {
    const roomForTwo = { count: 100, bytes: BYTES * 2 }

    it('takes an event that fills it exactly and refuses the next one', async () => {
      const service = setup('ready', roomForTwo)
      await expect(service.hold(sized(1000))).resolves.toBe('held')
      await expect(service.hold(sized(1000))).resolves.toBe('held')
      await expect(service.hold(sized(1000))).resolves.toBe('full')
      expect(queue.add).toHaveBeenCalledTimes(2)
    })

    it('counts bytes, not characters', async () => {
      const service = setup('ready', { bytes: BYTES })
      const wide = { ...EVENT, data: { body: 'é'.repeat(1000) } } as unknown as EventEnvelope
      await expect(service.hold(wide)).resolves.toBe('full')
    })

    it('does not let events held at the same moment pass it together', async () => {
      const service = setup('ready', roomForTwo)
      const outcomes = await Promise.all([1, 2, 3].map(() => service.hold(sized(1000))))
      expect(outcomes.sort()).toEqual(['full', 'held', 'held'])
    })

    // The ledger is memory: after a restart Redis says what already waits, the failed jobs included
    it.each(['waiting', 'active', 'delayed', 'failed'])(
      'counts the %s jobs Redis held before the start',
      async state => {
        stored.set('7', { state, bytes: BYTES * 2 })
        const service = setup('ready', roomForTwo)
        await expect(service.hold(sized(1000))).resolves.toBe('full')
      }
    )

    it('gets the room of a held event back as soon as it is done', async () => {
      const service = setup('ready', { bytes: BYTES })
      await service.hold(sized(1000))
      stored.delete(idOf(0))
      service.release(idOf(0))
      queue.getRanges.mockClear()
      await expect(service.hold(sized(1000))).resolves.toBe('held')
      expect(queue.getRanges).not.toHaveBeenCalled()
    })

    // Purged, or removed in the dashboard: only Redis knows
    it('reads Redis again before it refuses, at most once a second', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const service = setup('ready', { bytes: BYTES })
      await service.hold(sized(1000))
      stored.clear()
      queue.getRanges.mockClear()
      await expect(service.hold(sized(1000))).resolves.toBe('full')
      expect(queue.getRanges).not.toHaveBeenCalled()
      now.mockReturnValue(1_001_000)
      await expect(service.hold(sized(1000))).resolves.toBe('held')
      expect(queue.getRanges).toHaveBeenCalledTimes(1)
    })

    // Both found the ledger full and stale: the second one waits for the same read
    it('does not refuse an event while the read that may free its room runs', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const service = setup('ready', roomForTwo)
      await service.hold(sized(1000))
      await service.hold(sized(1000))
      stored.clear()
      now.mockReturnValue(1_002_000)
      let answer: (ids: string[]) => void = () => undefined
      queue.getRanges.mockReturnValueOnce(
        new Promise<string[]>(resolve => {
          answer = resolve
        })
      )
      const outcomes = Promise.all([service.hold(sized(1000)), service.hold(sized(1000))])
      // Redis is slower than anything else the second hold waits for
      await new Promise(resolve => setImmediate(resolve))
      answer([])
      await expect(outcomes).resolves.toEqual(['held', 'held'])
    })

    it('reads again when the room is taken while it counts the events', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const service = setup('ready', { bytes: BYTES })
      await service.hold(sized(10))
      stored.clear()
      service.release(idOf(0))
      let count: (waiting: number) => void = () => undefined
      queue.getJobCountByTypes.mockReturnValueOnce(
        new Promise<number>(resolve => {
          count = resolve
        })
      )
      const slow = service.hold(sized(1000))
      await service.hold(sized(1000))
      stored.clear()
      now.mockReturnValue(1_002_000)
      count(0)
      await expect(slow).resolves.toBe('held')
    })

    // A large backlog or a stalled read must not spend the time the add has
    it('adds the event when the read of the sizes does not answer', async () => {
      jest.useFakeTimers()
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const service = setup('ready', roomForTwo)
      queue.getRanges.mockReturnValue(new Promise(() => undefined))
      const outcome = service.hold(sized(1000))
      await jest.advanceTimersByTimeAsync(1000)
      await expect(outcome).resolves.toBe('held')
      expect(queue.add).toHaveBeenCalledTimes(1)
    })

    // One wait per hold: a second one would take the time the add has
    it('waits once for a read that does not answer, even to refuse', async () => {
      jest.useFakeTimers()
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const service = setup('ready', { bytes: BYTES })
      await service.hold(sized(1000))
      await jest.advanceTimersByTimeAsync(1000)
      queue.getRanges.mockReturnValue(new Promise(() => undefined))
      let outcome: string | undefined
      void service.hold(sized(1000)).then(result => {
        outcome = result
      })
      await jest.advanceTimersByTimeAsync(1000)
      expect(outcome).toBe('full')
    })

    it('does not warn again within the interval for reads that end well but late', async () => {
      jest.useFakeTimers()
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const service = setup('ready', { count: 100, bytes: 1 })
      queue.getRanges.mockImplementation(
        () => new Promise(resolve => setTimeout(resolve, 1500, []))
      )
      for (let round = 0; round < 2; round += 1) {
        const outcome = service.hold(sized(1000))
        await jest.advanceTimersByTimeAsync(3000)
        await outcome
      }
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('does not repeat a read that fails more than once a second, nor its warning', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const service = setup('ready', { count: 100 })
      queue.getRanges.mockRejectedValue(new Error('READONLY'))
      await service.hold(sized(1000))
      await service.hold(sized(1000))
      expect(queue.getRanges).toHaveBeenCalledTimes(1)
      now.mockReturnValue(1_001_000)
      await service.hold(sized(1000))
      expect(queue.getRanges).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('gives back the room of an add that failed', async () => {
      const service = setup('ready', { bytes: BYTES })
      queue.add.mockRejectedValueOnce(new Error('OOM'))
      await expect(service.hold(sized(1000))).rejects.toThrow('OOM')
      await expect(service.hold(sized(1000))).resolves.toBe('held')
    })

    // It may still land, so a read of Redis that does not show it yet must not free its room
    it('keeps the room of an add that has not answered', async () => {
      jest.useFakeTimers()
      const service = setup('ready', { bytes: BYTES })
      queue.add.mockReturnValueOnce(new Promise(() => undefined))
      const first = service.hold(sized(1000)).catch((error: unknown) => error)
      await jest.advanceTimersByTimeAsync(5000)
      await first
      await expect(service.hold(sized(1000))).resolves.toBe('full')
      expect(queue.getRanges).toHaveBeenCalled()
    })

    // The only copy of the event: it is not lost because its size could not be checked
    it('holds an event when Redis was never read and the read fails', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const service = setup('ready', roomForTwo)
      queue.getRanges.mockRejectedValue(new Error('READONLY'))
      await expect(service.hold(sized(1000))).resolves.toBe('held')
      expect(warn).toHaveBeenCalledTimes(1)
    })

    // Redis that never lets the sizes be read must not leave the bytes without a bound
    it('still bounds what it added itself while no read has worked', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const service = setup('ready', { bytes: BYTES })
      queue.getRanges.mockRejectedValue(new Error('READONLY'))
      await expect(service.hold(sized(1000))).resolves.toBe('held')
      await expect(service.hold(sized(1000))).resolves.toBe('full')
    })

    it('decides on what it knows when a later read fails', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const service = setup('ready', { bytes: BYTES })
      await service.hold(sized(1000))
      queue.getRanges.mockRejectedValue(new Error('gone'))
      now.mockReturnValue(1_002_000)
      await expect(service.hold(sized(1000))).resolves.toBe('full')
    })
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
