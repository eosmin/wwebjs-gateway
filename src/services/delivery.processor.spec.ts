import { createHmac } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { Logger } from '@nestjs/common'
import { DelayedError, UnrecoverableError } from 'bullmq'

import { TEST_ENV } from '../../tests/helpers/env.js'
import { NotFoundError } from '../common/errors.js'
import { signWebhook } from '../common/lib/crypto.js'
import * as retryModule from '../common/lib/retry.js'
import { parseEnv } from '../config/env.schema.js'
import type { Webhook, WebhookDelivery } from '../database/models.js'
import type {
  DeliveriesRepository,
  DeliveryAttempt
} from '../database/repositories/deliveries.repository.js'
import { REDACTED } from '../infra/logger/redaction.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import type { RedisService } from '../infra/redis/redis.service.js'

import type { DeliveryEnvelope, DeliveryQueueService } from './delivery-queue.service.js'
import { DeliveryAttemptFailed, DeliveryProcessor } from './delivery.processor.js'
import { WebhookBreaker } from './webhook-breaker.js'
import type { WebhookService } from './webhook.service.js'

const LOOPBACK = '127.0.0.1'
const SECRET = 'whsec_current'
const SENTINEL = 'sentinel-message-text'

const realRetry = jest.requireActual<typeof retryModule>('../common/lib/retry.js').retry

const workers: {
  name: string
  options: Record<string, unknown>
  handlers: Map<string, unknown>
}[] = []
const workerClose = jest.fn((_force?: boolean) => Promise.resolve())

// A loopback port nothing listens on: a connection to it is refused at once
const unusedPort = async (): Promise<number> => {
  const closed = createServer()
  await new Promise<void>(resolve => closed.listen(0, LOOPBACK, resolve))
  const { port } = closed.address() as AddressInfo
  await new Promise<void>(resolve => closed.close(() => resolve()))
  return port
}

// The classification of database errors has its own spec; here only what the processor does with it
jest.mock('../database/db-errors.js', () => {
  // The real classifier for everything the fake name does not cover
  const actual = jest.requireActual<{
    isRetrySafeDbError(error: unknown): boolean
    isTransientDbError(error: unknown): boolean
    isDatabaseUnavailable(error: unknown): boolean
  }>('../database/db-errors.js')
  return {
    isDatabaseUnavailable: (error: unknown) =>
      (error instanceof Error && error.name === 'DatabaseDownError') ||
      actual.isDatabaseUnavailable(error),
    isTransientDbError: (error: unknown) =>
      (error instanceof Error &&
        ['TransientDatabaseError', 'LostConnectionError'].includes(error.name)) ||
      actual.isTransientDbError(error),
    isRetrySafeDbError: (error: unknown) =>
      (error instanceof Error && error.name === 'TransientDatabaseError') ||
      actual.isRetrySafeDbError(error)
  }
})

jest.mock('bullmq', () => ({
  ...jest.requireActual<object>('bullmq'),
  Worker: jest.fn((name: string, _processor: unknown, options: Record<string, unknown>) => {
    const handlers = new Map<string, unknown>()
    workers.push({ name, options, handlers })
    return {
      on: jest.fn((event: string, handler: unknown) => handlers.set(event, handler)),
      close: workerClose
    }
  })
}))

const envelope = (overrides: Partial<DeliveryEnvelope> = {}): DeliveryEnvelope => ({
  id: 'evt_1',
  event: 'message',
  sessionId: 'main',
  seq: 7,
  timestamp: '2026-01-01T00:00:00.000Z',
  data: { body: SENTINEL, text: 'añá 😀' },
  ...overrides
})

interface Received {
  headers: IncomingHttpHeaders
  body: string
}

// The second signature as docs/webhooks.md tells a receiver to compute it, from what it received
const v2 = (secret: string, headers: IncomingHttpHeaders, body: string): string => {
  const signed = ['timestamp', 'delivery', 'event', 'seq'].map(
    name => headers[`x-gateway-${name}`] as string
  )
  return `sha256=${createHmac('sha256', secret)
    .update(['v2', ...signed, body].join('\n'))
    .digest('hex')}`
}

// The deadline of a request when a test does not ask for one
const DEFAULT_TIMEOUT_MS = 2000

describe('DeliveryProcessor', () => {
  let server: Server
  let port = 0
  let received: Received[] = []
  let answer: (index: number) => { status: number; delay?: number } = () => ({ status: 200 })
  const logged: string[] = []
  const delayed: NodeJS.Timeout[] = []
  // A request that reached the server is signalled here, and one that waits on `gate` is answered
  // when the test opens it: no timer decides whether a slot is still taken
  let arrived: (() => void) | undefined
  let gate: Promise<void> | undefined

  // A request of the default deadline never runs out of time, so a loaded machine cannot fail a
  // delivery that is answered; Jest still ends one that is not. A test of the timeout asks for its own
  let deadlineSpy: jest.SpyInstance

  beforeEach(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    deadlineSpy = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(ms =>
        ms === DEFAULT_TIMEOUT_MS ? new AbortController().signal : timeout(ms)
      )
  })

  afterEach(() => deadlineSpy.mockRestore())

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        received.push({ headers: request.headers, body: Buffer.concat(chunks).toString('utf8') })
        arrived?.()
        const { status, delay } = answer(received.length - 1)
        const reply = (): void => {
          response.statusCode = status
          if (status >= 300 && status < 400) {
            response.setHeader('location', 'http://169.254.169.254/latest/meta-data')
          }
          response.end('x'.repeat(10))
        }
        if (gate !== undefined) void gate.then(reply)
        else if (delay === undefined) reply()
        else delayed.push(setTimeout(reply, delay))
      })
    })
    await new Promise<void>(resolve => server.listen(0, LOOPBACK, resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    for (const timer of delayed) clearTimeout(timer)
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  beforeEach(() => {
    received = []
    arrived = undefined
    gate = undefined
    answer = () => ({ status: 200 })
    logged.length = 0
    workers.length = 0
    workerClose.mockClear()
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(String(args[0]))
      })
    }
  })
  afterEach(() => jest.restoreAllMocks())

  const webhook = (overrides: Partial<Webhook> = {}): Webhook => ({
    id: 'w1',
    sessionId: 'main',
    url: `http://${LOOPBACK}:${port}/in`,
    secret: SECRET,
    events: ['*'],
    enabled: true,
    mediaMode: 'reference',
    includeRaw: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides
  })

  function setup(
    options: { webhooks?: (Webhook | undefined)[]; env?: Record<string, string> } = {}
  ) {
    const ended = jest.fn((_job: unknown) => Promise.resolve())
    const hooks = options.webhooks ?? [webhook()]
    let reads = 0
    const require = jest.fn((id: string) => {
      const row = hooks[Math.min(reads, hooks.length - 1)]
      reads += 1
      return row === undefined
        ? Promise.reject(new NotFoundError('NOT_FOUND', `Webhook "${id}" does not exist`))
        : Promise.resolve(row)
    })
    const row: { current: Partial<WebhookDelivery> | null } = {
      current: { id: 'd1', webhookId: 'w1', status: 'pending', attempts: 2 }
    }
    const attempts: DeliveryAttempt[] = []
    const findById = jest.fn((_id: string) =>
      Promise.resolve(row.current as WebhookDelivery | null)
    )
    const recordAttempt = jest.fn(
      (_id: string, attempt: DeliveryAttempt, _at: Date, _expected?: number) => {
        attempts.push(attempt)
        return Promise.resolve(true)
      }
    )
    const failUnqueued = jest.fn((_id: string, _error: string) => Promise.resolve(true))
    const metrics = new MetricsService()
    const abandoned = new Set<string>()
    const config = parseEnv({
      ...TEST_ENV,
      WEBHOOK_PRIVATE_HOST_ALLOWLIST: LOOPBACK,
      WEBHOOK_TIMEOUT_MS: String(DEFAULT_TIMEOUT_MS),
      ...options.env
    })
    const breaker = new WebhookBreaker(config, metrics)
    const processor = new DeliveryProcessor(
      config,
      { client: {} } as unknown as RedisService,
      { require } as unknown as WebhookService,
      { findById, recordAttempt, failUnqueued } as unknown as DeliveriesRepository,
      metrics,
      {
        takeAbandoned: (jobId: string) => abandoned.delete(jobId),
        ended
      } as unknown as DeliveryQueueService,
      breaker
    )
    return {
      ended,
      abandoned,
      breaker,
      processor,
      require,
      row,
      attempts,
      findById,
      recordAttempt,
      failUnqueued,
      metrics
    }
  }

  const job = (
    overrides: {
      data?: unknown
      attemptsMade?: number
      attempts?: number
      attemptsStarted?: number
      timestamp?: number
    } = {}
  ): Parameters<DeliveryProcessor['process']>[0] => ({
    id: 'd1_job',
    data: overrides.data ?? { deliveryId: 'd1', webhookId: 'w1', envelope: envelope() },
    attemptsMade: overrides.attemptsMade ?? 0,
    opts: { attempts: overrides.attempts ?? 3 },
    attemptsStarted: overrides.attemptsStarted ?? 1,
    timestamp: overrides.timestamp ?? Date.now(),
    moveToDelayed: jest.fn(() => Promise.resolve())
  })

  const results = async (metrics: MetricsService): Promise<Record<string, number>> => {
    const values = (await metrics.metrics.webhookDeliveries.get()).values
    return Object.fromEntries(values.map(v => [String(v.labels['result']), v.value]))
  }

  // The add was not confirmed in time and its caller was told it failed: the row is a dead letter,
  // and a retry sends it. The job that lands late must not send it too.
  it('drops a job whose add was given up, without reading anything and without a request', async () => {
    const { processor, abandoned, require, findById, attempts } = setup()
    abandoned.add('d1_job')

    await expect(processor.process(job())).resolves.toBe('dropped')

    expect(received).toHaveLength(0)
    expect(require).not.toHaveBeenCalled()
    expect(findById).not.toHaveBeenCalled()
    expect(attempts).toHaveLength(0)
  })

  // The worker can take the job before the time limit of its add runs out
  it('asks again just before the request, for an add given up while the job was being read', async () => {
    const { processor, abandoned, findById, row } = setup()
    findById.mockImplementationOnce(() => {
      abandoned.add('d1_job')
      return Promise.resolve(row.current as WebhookDelivery | null)
    })

    await expect(processor.process(job())).resolves.toBe('dropped')

    expect(received).toHaveLength(0)
  })

  describe('a paused webhook', () => {
    const quick = { WEBHOOK_BREAKER_THRESHOLD: '2', WEBHOOK_BREAKER_COOLDOWN_MS: '60000' }
    const failing = (): void => {
      answer = () => ({ status: 500 })
    }
    const pauseIt = async (processor: DeliveryProcessor): Promise<void> => {
      failing()
      for (let index = 0; index < 2; index += 1) {
        await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
      }
    }
    const later = (ms: number): void => {
      const now = Date.now()
      jest.spyOn(Date, 'now').mockImplementation(() => now + ms)
    }
    const movedFor = (held: ReturnType<typeof job>): number => {
      const [until] = (held.moveToDelayed as jest.Mock).mock.calls[0] as [number]
      return until - Date.now()
    }

    it('holds its deliveries in the queue until the pause ends, without an attempt, a request or a read', async () => {
      const { processor, attempts, require, breaker } = setup({ env: quick })
      await pauseIt(processor)
      const held = job()

      await expect(processor.process(held, 'token')).rejects.toBeInstanceOf(DelayedError)

      expect(breaker.pauseOf('w1')).not.toBeNull()
      expect(movedFor(held)).toBeGreaterThan(59_000)
      expect(movedFor(held)).toBeLessThanOrEqual(75_000)
      expect(received).toHaveLength(2)
      expect(require).toHaveBeenCalledTimes(2)
      expect(attempts).toHaveLength(2)
    })

    it('tries one delivery when the pause ends, and sends again once it succeeds', async () => {
      const { processor, breaker } = setup({ env: quick })
      await pauseIt(processor)
      answer = () => ({ status: 200 })
      later(60_000)

      await expect(processor.process(job())).resolves.toBe('delivered')

      expect(breaker.pauseOf('w1')).toBeNull()
      await expect(processor.process(job())).resolves.toBe('delivered')
    })

    it('stays paused when that delivery fails', async () => {
      const { processor, breaker } = setup({ env: quick })
      await pauseIt(processor)
      later(60_000)

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
      await expect(processor.process(job())).rejects.toBeInstanceOf(DelayedError)

      expect(breaker.pauseOf('w1')?.consecutiveFailures).toBe(3)
    })

    it('resumes with a ping that succeeds', async () => {
      const { processor, breaker } = setup({ env: quick })
      await pauseIt(processor)
      answer = () => ({ status: 200 })
      const ping = job({
        data: { deliveryId: 'd1', webhookId: 'w1', envelope: envelope({ event: 'ping', seq: 0 }) }
      })

      await expect(processor.process(ping)).resolves.toBe('delivered')

      expect(breaker.pauseOf('w1')).toBeNull()
    })

    it('puts a delivery held longer than the limit in the dead letters, where a retry sends it', async () => {
      const { processor, failUnqueued, metrics } = setup({ env: quick })
      await pauseIt(processor)
      const old = job({ timestamp: Date.now() - 3_600_001 })

      await expect(processor.process(old, 'token')).resolves.toBe('dropped')

      expect(failUnqueued).toHaveBeenCalledWith('d1', expect.stringContaining('paused'))
      expect(old.moveToDelayed).not.toHaveBeenCalled()
      expect(received).toHaveLength(2)
      expect((await results(metrics))['dropped']).toBe(1)
    })

    it.each([
      ['has no pending row to take its place', () => Promise.resolve(false)],
      ['cannot be written to the dead letters', () => Promise.reject(new Error('down'))]
    ])('keeps an old delivery in the queue when it %s', async (_case, write) => {
      const { processor, failUnqueued } = setup({ env: quick })
      await pauseIt(processor)
      failUnqueued.mockImplementation(write)
      const old = job({ timestamp: Date.now() - 3_600_001 })

      await expect(processor.process(old, 'token')).rejects.toBeInstanceOf(DelayedError)

      expect(old.moveToDelayed).toHaveBeenCalledTimes(1)
    })

    it('brings a held QR code back when its life ends, however long the pause', async () => {
      const { processor } = setup({
        env: { ...quick, WEBHOOK_BREAKER_COOLDOWN_MS: '3600000' },
        webhooks: [webhook({ events: ['*', 'qr'] })]
      })
      await pauseIt(processor)
      const fresh = job({
        data: {
          deliveryId: 'd1',
          webhookId: 'w1',
          envelope: envelope({
            event: 'qr',
            data: { qr: 'fresh-once' },
            timestamp: new Date().toISOString()
          })
        }
      })

      await expect(processor.process(fresh, 'token')).rejects.toBeInstanceOf(DelayedError)

      expect(movedFor(fresh)).toBeLessThanOrEqual(300_001)
    })

    it.each(['failed', 'success'] as const)(
      'drops an old delivery whose row is already %s: the job is not its only copy',
      async status => {
        const { processor, failUnqueued, row } = setup({ env: quick })
        await pauseIt(processor)
        // The write of before landed and its answer was lost
        failUnqueued.mockResolvedValue(false)
        row.current = { id: 'd1', webhookId: 'w1', status }
        const old = job({ timestamp: Date.now() - 3_600_001 })

        await expect(processor.process(old, 'token')).resolves.toBe('dropped')

        expect(old.moveToDelayed).not.toHaveBeenCalled()
      }
    )

    it('says once that the database is down, not once per held delivery', async () => {
      const { processor, failUnqueued } = setup({ env: quick })
      await pauseIt(processor)
      const down = new Error('down')
      down.name = 'DatabaseDownError'
      failUnqueued.mockRejectedValue(down)
      logged.length = 0

      for (let index = 0; index < 3; index += 1) {
        const old = job({ timestamp: Date.now() - 3_600_001 })
        await expect(processor.process(old, 'token')).rejects.toBeInstanceOf(DelayedError)
      }

      expect(logged.filter(line => line.includes('database'))).toHaveLength(1)
    })

    it('gives the try of a pause to the next delivery when the database is down for it', async () => {
      const { processor, require, breaker } = setup({ env: quick })
      await pauseIt(processor)
      later(60_000)
      const down = new Error('down')
      down.name = 'DatabaseDownError'
      require.mockRejectedValueOnce(down)
      await expect(processor.process(job())).rejects.toBeInstanceOf(DelayedError)
      answer = () => ({ status: 200 })

      await expect(processor.process(job())).resolves.toBe('delivered')

      expect(breaker.pauseOf('w1')).toBeNull()
    })

    it('gives the try of a pause back when the limit refuses it', async () => {
      const { processor, breaker } = setup({
        env: { ...quick, WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK: '1' }
      })
      await pauseIt(processor)
      let open: () => void = () => undefined
      gate = new Promise<void>(resolve => {
        open = resolve
      })
      const arrival = new Promise<void>(resolve => {
        arrived = resolve
      })
      // A ping takes the only slot, and is still out when the pause ends
      const ping = processor.process(
        job({
          data: { deliveryId: 'd1', webhookId: 'w1', envelope: envelope({ event: 'ping', seq: 0 }) }
        })
      )
      const pinged = expect(ping).rejects.toBeInstanceOf(DeliveryAttemptFailed)
      await arrival
      later(60_000)
      await expect(processor.process(job())).rejects.toBeInstanceOf(DelayedError)

      expect('pass' in breaker.admit('w1')).toBe(true)
      open()
      await pinged
    })

    it('does not send a QR code that grew old while it was sent back', async () => {
      const { processor, failUnqueued } = setup({ webhooks: [webhook({ events: ['*', 'qr'] })] })
      const returned = job({
        attemptsStarted: 3,
        attemptsMade: 1,
        data: {
          deliveryId: 'd1',
          webhookId: 'w1',
          envelope: envelope({ event: 'qr', data: { qr: 'fresh-once' } })
        }
      })

      await expect(processor.process(returned)).resolves.toBe('dropped')

      expect(received).toHaveLength(0)
      expect(failUnqueued).toHaveBeenCalledWith('d1', expect.stringContaining('expired'))
    })

    it('does not hold a QR code past its life', async () => {
      const { processor, failUnqueued } = setup({
        env: quick,
        webhooks: [webhook({ events: ['*', 'qr'] })]
      })
      await pauseIt(processor)
      const stale = job({
        data: {
          deliveryId: 'd1',
          webhookId: 'w1',
          envelope: envelope({ event: 'qr', data: { qr: 'fresh-once' } })
        }
      })

      await expect(processor.process(stale, 'token')).resolves.toBe('dropped')

      expect(failUnqueued).toHaveBeenCalledWith('d1', expect.stringContaining('expired'))
      expect(stale.moveToDelayed).not.toHaveBeenCalled()
    })

    it('forgets the pause of a webhook that no longer exists', async () => {
      const { processor, breaker } = setup({
        env: quick,
        webhooks: [webhook(), webhook(), undefined]
      })
      await pauseIt(processor)
      later(60_000)

      await expect(processor.process(job())).resolves.toBe('dropped')

      expect(breaker.pauseOf('w1')).toBeNull()
    })
  })

  describe('the limit per webhook', () => {
    const limited = { WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK: '1' }

    it.each([
      ['10', '10'],
      ['12', '10']
    ])(
      'warns at the start when the limit (%s) is not below the worker slots (%s)',
      (cap, slots) => {
        const { processor } = setup({
          env: { WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK: cap, WEBHOOK_WORKER_CONCURRENCY: slots }
        })
        processor.onModuleInit()
        expect(logged.some(line => line.includes('WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK'))).toBe(true)
      }
    )

    it('says nothing at the start when the limit is below the worker slots', () => {
      const { processor } = setup({
        env: { WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK: '9', WEBHOOK_WORKER_CONCURRENCY: '10' }
      })
      processor.onModuleInit()
      expect(logged.some(line => line.includes('WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK'))).toBe(false)
    })
    // The first request is held at the server until `open()`; resolves once it has arrived
    const hold = (): { open: () => void; arrival: Promise<void> } => {
      let open: () => void = () => undefined
      gate = new Promise<void>(resolve => {
        open = resolve
      })
      const arrival = new Promise<void>(resolve => {
        arrived = resolve
      })
      return { open, arrival }
    }

    it('sends a delivery of a webhook at its limit back to the queue, without an attempt and without a request', async () => {
      const { open, arrival } = hold()
      const { processor, attempts, require, findById, metrics } = setup({ env: limited })
      const first = processor.process(job())
      await arrival
      const second = job({ data: { deliveryId: 'd2', webhookId: 'w1', envelope: envelope() } })
      const random = jest.spyOn(Math, 'random').mockReturnValue(0.5)
      const now = Date.now()
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now)

      await expect(processor.process(second, 'token-2')).rejects.toBeInstanceOf(DelayedError)

      random.mockRestore()
      clock.mockRestore()
      const [until, token] = (second.moveToDelayed as jest.Mock).mock.calls[0] as [number, string]
      // 500 ms plus a jitter of up to 500 ms more: 0.5 of it is 250 ms
      expect(until - now).toBe(750)
      expect(token).toBe('token-2')
      // A saturated webhook is told apart from a failing one
      expect(await results(metrics)).toEqual({ deferred: 1 })
      expect(received).toHaveLength(1)
      // The deferred job read nothing: a stuck webhook with a backlog must not cost a read per pass
      expect(require).toHaveBeenCalledTimes(1)
      expect(findById).toHaveBeenCalledTimes(1)
      open()
      await first
      expect(attempts).toHaveLength(1)
    })

    it('waits longer in the queue the more the limit sent a delivery back', async () => {
      const { open, arrival } = hold()
      const { processor } = setup({ env: limited })
      const first = processor.process(job())
      await arrival
      const waiting = job()
      jest.spyOn(Math, 'random').mockReturnValue(0)
      const now = Date.now()
      jest.spyOn(Date, 'now').mockReturnValue(now)

      for (let sent = 0; sent < 14; sent += 1) {
        await expect(processor.process(waiting, 'token')).rejects.toBeInstanceOf(DelayedError)
      }

      const waits = (waiting.moveToDelayed as jest.Mock).mock.calls.map(
        call => (call as [number])[0] - now
      )
      expect(waits).toEqual([...Array<number>(9).fill(500), 1000, 2000, 4000, 8000, 8000])
      open()
      await first
    })

    // A job held by a pause or by a database outage has started many times without the limit
    it('does not count the starts the limit did not send back', async () => {
      const { open, arrival } = hold()
      const { processor } = setup({ env: limited })
      const first = processor.process(job())
      await arrival
      const returning = job({ attemptsStarted: 40 })
      jest.spyOn(Math, 'random').mockReturnValue(0)
      const now = Date.now()
      jest.spyOn(Date, 'now').mockReturnValue(now)

      await expect(processor.process(returning, 'token')).rejects.toBeInstanceOf(DelayedError)

      expect((returning.moveToDelayed as jest.Mock).mock.calls[0]).toEqual([now + 500, 'token'])
      open()
      await first
    })

    it('lets as many deliveries through as the limit says, and defers the next', async () => {
      const { open, arrival } = hold()
      const { processor } = setup({ env: { WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK: '2' } })
      const first = processor.process(job())
      await arrival
      // A slot is taken as the call starts, before anything is read
      const second = processor.process(job())

      await expect(processor.process(job())).rejects.toBeInstanceOf(DelayedError)

      open()
      await Promise.all([first, second])
      expect(received).toHaveLength(2)
    })

    it('does not hold the deliveries of another webhook', async () => {
      const { open, arrival } = hold()
      const { processor, row } = setup({
        env: limited,
        webhooks: [webhook(), webhook({ id: 'w2' })]
      })
      const first = processor.process(job())
      await arrival
      row.current = { id: 'd2', webhookId: 'w2', status: 'pending' }
      const other = job({ data: { deliveryId: 'd2', webhookId: 'w2', envelope: envelope() } })
      gate = undefined

      await expect(processor.process(other)).resolves.toBe('delivered')

      expect(other.moveToDelayed).not.toHaveBeenCalled()
      open()
      await first
    })

    describe('a deferral the queue does not take at once', () => {
      // The pauses between the tries are zero: nothing here depends on the clock
      beforeEach(() => {
        jest.spyOn(Math, 'random').mockReturnValue(0)
      })
      const refused = (): Error =>
        new Error("OOM command not allowed when used memory > 'maxmemory'")
      const atLimit = async () => {
        const { open, arrival } = hold()
        const context = setup({ env: limited })
        const first = context.processor.process(job())
        await arrival
        return { ...context, open, first }
      }

      // Throwing anything else would spend an attempt on a delivery that was never sent
      it('moves the job again, and no attempt is spent', async () => {
        const { processor, open, first } = await atLimit()
        const second = job()
        jest.mocked(second.moveToDelayed).mockRejectedValueOnce(refused())

        await expect(processor.process(second, 'token')).rejects.toBeInstanceOf(DelayedError)

        expect(second.moveToDelayed).toHaveBeenCalledTimes(2)
        open()
        await first
      })

      it('gives up after a bounded number of tries and lets the failure through', async () => {
        const { processor, open, first } = await atLimit()
        const second = job()
        jest.mocked(second.moveToDelayed).mockRejectedValue(refused())
        jest
          .spyOn(retryModule, 'retry')
          .mockImplementation((operation, options) =>
            realRetry(operation, { ...options, sleep: () => Promise.resolve() })
          )

        await expect(processor.process(second, 'token')).rejects.toThrow('OOM')

        expect(second.moveToDelayed).toHaveBeenCalledTimes(8)
        open()
        await first
      })

      // BullMQ answers these with a number: the job is gone or held by another, for good
      it('does not move again a job the queue says is no longer its own', async () => {
        const { processor, open, first } = await atLimit()
        const second = job()
        jest
          .mocked(second.moveToDelayed)
          .mockRejectedValue(Object.assign(new Error('Missing lock for job 1'), { code: -2 }))

        await expect(processor.process(second, 'token')).rejects.toThrow('Missing lock')

        expect(second.moveToDelayed).toHaveBeenCalledTimes(1)
        open()
        await first
      })

      it('moves the job again when the database is down too', async () => {
        const { processor, require } = setup()
        const down = Object.assign(new Error('down'), { name: 'DatabaseDownError' })
        require.mockRejectedValueOnce(down)
        const waiting = job()
        jest.mocked(waiting.moveToDelayed).mockRejectedValueOnce(refused())

        await expect(processor.process(waiting, 'token')).rejects.toBeInstanceOf(DelayedError)

        expect(waiting.moveToDelayed).toHaveBeenCalledTimes(2)
      })
    })

    it('gives the slot back when the delivery ends without a request', async () => {
      const { processor } = setup({ env: limited, webhooks: [undefined, webhook()] })
      await expect(processor.process(job())).resolves.toBe('dropped')

      await expect(processor.process(job())).resolves.toBe('delivered')
    })

    it('gives the slot back when the address is refused, and when the request fails or succeeds', async () => {
      const { processor } = setup({
        env: limited,
        webhooks: [webhook({ url: 'http://169.254.169.254/in' }), webhook(), webhook()]
      })
      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
      answer = () => ({ status: 500 })
      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
      answer = () => ({ status: 200 })

      await expect(processor.process(job())).resolves.toBe('delivered')
      expect(received).toHaveLength(2)
    })
  })

  describe('the request', () => {
    it('posts the event with the headers and the signature of the TDD', async () => {
      const { processor, recordAttempt } = setup()
      const before = Math.floor(Date.now() / 1000)

      await processor.process(job())

      expect(received).toHaveLength(1)
      const { headers, body } = received[0] as Received
      expect(headers['content-type']).toBe('application/json')
      expect(headers['user-agent']).toMatch(/^wwebjs-gateway\/\d+\.\d+\.\d+/)
      expect(headers['x-gateway-event']).toBe('message')
      expect(headers['x-gateway-delivery']).toBe('d1')
      expect(headers['x-gateway-seq']).toBe('7')
      const timestamp = Number(headers['x-gateway-timestamp'])
      expect(timestamp).toBeGreaterThanOrEqual(before)
      expect(timestamp).toBeLessThanOrEqual(before + 5)
      expect(headers['x-gateway-signature']).toBe(signWebhook(SECRET, timestamp, body))
      expect(headers.host).toBe(`${LOOPBACK}:${port}`)
      expect(JSON.parse(body)).toEqual(envelope())
      expect(recordAttempt).toHaveBeenCalledWith(
        'd1',
        { status: 'success', statusCode: 200 },
        expect.any(Date),
        undefined
      )
    })

    it('signs exactly the bytes it sends', async () => {
      const { processor } = setup()
      const text = 'ñ 😀 "quoted" \\ <tag>  '

      await processor.process(
        job({ data: { deliveryId: 'd1', webhookId: 'w1', envelope: envelope({ data: { text } }) } })
      )

      const { headers, body } = received[0] as Received
      expect(body).toBe(JSON.stringify(envelope({ data: { text } })))
      expect(headers['x-gateway-signature']).toBe(
        signWebhook(SECRET, Number(headers['x-gateway-timestamp']), body)
      )
    })

    it('counts the success and times the attempt', async () => {
      const { processor, metrics } = setup()

      await expect(processor.process(job())).resolves.toBe('delivered')

      expect(await results(metrics)).toEqual({ success: 1 })
      expect((await metrics.metrics.webhookDurationSeconds.get()).values.length).toBeGreaterThan(0)
    })

    // The second signature covers the headers a receiver acts on, which the first one does not
    it('signs the delivery id, the event and the seq with the body in a second signature', async () => {
      const { processor } = setup()

      await processor.process(job())

      const { headers, body } = received[0] as Received
      expect(headers['x-gateway-signature-v2']).toBe(v2(SECRET, headers, body))
      const timestamp = Number(headers['x-gateway-timestamp'])
      expect(headers['x-gateway-signature']).toBe(signWebhook(SECRET, timestamp, body))
    })
  })

  describe('the shape of what is sent', () => {
    const media = { mimetype: 'image/png', size: 3, downloadUrl: 'https://gw/media' }
    const message = (id: string) => ({
      id,
      body: SENTINEL,
      raw: { type: 'image' },
      media: { ...media, base64: 'YWJj' }
    })
    const queued = (event = 'message', data: DeliveryEnvelope['data'] = message('m1')) =>
      job({ data: { deliveryId: 'd1', webhookId: 'w1', envelope: envelope({ event, data }) } })
    const sentData = (index = 0): unknown =>
      (JSON.parse((received[index] as Received).body) as DeliveryEnvelope).data

    it('applies the mode and the raw choice the webhook has at each attempt', async () => {
      answer = index => ({ status: index === 0 ? 500 : 200 })
      const { processor } = setup({
        webhooks: [
          webhook({ mediaMode: 'inline', includeRaw: true }),
          webhook({ mediaMode: 'none', includeRaw: false })
        ]
      })

      await expect(processor.process(queued())).rejects.toThrow()
      await processor.process({ ...queued(), attemptsMade: 1 })

      expect(sentData(0)).toEqual(message('m1'))
      expect(sentData(1)).toEqual({ id: 'm1', body: SENTINEL })
      const { headers, body } = received[1] as Received
      expect(headers['x-gateway-signature']).toBe(
        signWebhook(SECRET, Number(headers['x-gateway-timestamp']), body)
      )
      expect(headers['x-gateway-signature-v2']).toBe(v2(SECRET, headers, body))
    })

    it('drops the bytes of a webhook that went back to references', async () => {
      const { processor } = setup({ webhooks: [webhook({ includeRaw: true })] })

      await processor.process(queued())

      expect(sentData()).toEqual({ ...message('m1'), media })
    })

    it('drops the bytes over the inline limit of the moment', async () => {
      const { processor } = setup({
        webhooks: [webhook({ mediaMode: 'inline' })],
        env: { WEBHOOK_INLINE_MEDIA_MAX_BYTES: '2' }
      })

      await processor.process(queued())

      expect(sentData()).toMatchObject({ media })
      expect(sentData()).not.toHaveProperty('media.base64')
    })

    it('follows INCLUDE_RAW for a webhook that makes no choice', async () => {
      const { processor } = setup({ env: { INCLUDE_RAW: 'false' } })

      await processor.process(queued())

      expect(sentData()).not.toHaveProperty('raw')
    })

    // The job was made while INCLUDE_RAW was on: turned off since, nothing carries raw data
    it('sends no raw once INCLUDE_RAW is off, whatever the webhook chose before', async () => {
      const { processor } = setup({
        webhooks: [webhook({ includeRaw: true })],
        env: { INCLUDE_RAW: 'false' }
      })

      await processor.process(queued())

      expect(sentData()).not.toHaveProperty('raw')
    })

    it('sends an event whose name the catalog does not know as it is', async () => {
      const { processor } = setup()

      await expect(processor.process(queued('constructor', { raw: 'content' }))).resolves.toBe(
        'delivered'
      )

      expect(sentData()).toEqual({ raw: 'content' })
    })

    it('reaches every message of a batch', async () => {
      const { processor } = setup({ webhooks: [webhook({ mediaMode: 'none', includeRaw: false })] })

      await processor.process(queued('message_batch', { messages: [message('m1'), message('m2')] }))

      expect(sentData()).toEqual({
        messages: [
          { id: 'm1', body: SENTINEL },
          { id: 'm2', body: SENTINEL }
        ]
      })
    })

    it('leaves the keys of an event that carries no message as they are', async () => {
      const { processor } = setup({ webhooks: [webhook({ mediaMode: 'none', includeRaw: false })] })

      await processor.process(queued('call', { raw: 'content', media: 'content' }))

      expect(sentData()).toEqual({ raw: 'content', media: 'content' })
    })
  })

  describe('a failed attempt', () => {
    it.each([500, 503, 404, 410, 429, 302])(
      'records a %s as a failure to retry, with the status',
      async status => {
        answer = () => ({ status })
        const { processor, attempts, metrics } = setup()

        await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

        expect(attempts).toEqual([
          { status: 'pending', statusCode: status, error: `The receiver answered ${status}` }
        ])
        expect(await results(metrics)).toEqual({ retry: 1 })
        // A redirect is not followed: the one request is all the server saw
        expect(received).toHaveLength(1)
      }
    )

    it('goes to the dead letters when it was the last attempt', async () => {
      answer = () => ({ status: 500 })
      const { processor, attempts, metrics } = setup()

      await expect(processor.process(job({ attemptsMade: 2, attempts: 3 }))).rejects.toBeInstanceOf(
        DeliveryAttemptFailed
      )

      expect(attempts).toEqual([
        { status: 'failed', statusCode: 500, error: 'The receiver answered 500' }
      ])
      expect(await results(metrics)).toEqual({ failed: 1 })
    })

    it('stays pending on the attempt before the last one', async () => {
      answer = () => ({ status: 500 })
      const { processor, attempts } = setup()

      await expect(processor.process(job({ attemptsMade: 1, attempts: 3 }))).rejects.toThrow()

      expect(attempts[0]?.status).toBe('pending')
    })

    it('treats a job without a limit as a single attempt', async () => {
      answer = () => ({ status: 500 })
      const { processor, attempts } = setup()

      await expect(processor.process({ ...job(), opts: {} })).rejects.toBeInstanceOf(
        DeliveryAttemptFailed
      )

      expect(attempts[0]?.status).toBe('failed')
    })

    it('times out a receiver that does not answer', async () => {
      answer = () => ({ status: 200, delay: 1000 })
      const { processor, attempts } = setup({ env: { WEBHOOK_TIMEOUT_MS: '150' } })

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

      expect(attempts).toEqual([
        { status: 'pending', statusCode: null, error: 'The receiver did not answer in 150 ms' }
      ])
    })

    it('records a connection that fails, without the URL', async () => {
      const closedPort = await unusedPort()
      const { processor, attempts } = setup({
        webhooks: [webhook({ url: `http://${LOOPBACK}:${closedPort}/secret-path-token` })]
      })

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

      expect(attempts).toEqual([
        { status: 'pending', statusCode: null, error: 'The connection failed (ECONNREFUSED)' }
      ])
      expect(JSON.stringify(attempts)).not.toContain('secret-path-token')
    })
  })

  describe('the address check', () => {
    it('refuses a private target on every attempt, without connecting', async () => {
      const { processor, attempts } = setup({
        env: { WEBHOOK_PRIVATE_HOST_ALLOWLIST: '' },
        webhooks: [webhook({ url: `http://${LOOPBACK}:${port}/in` })]
      })

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
      await expect(processor.process(job({ attemptsMade: 1 }))).rejects.toBeInstanceOf(
        DeliveryAttemptFailed
      )

      expect(received).toHaveLength(0)
      expect(attempts.map(attempt => attempt.error)).toEqual([
        'The URL is not allowed: the host does not resolve to a public address',
        'The URL is not allowed: the host does not resolve to a public address'
      ])
    })

    // DNS rebinding: `localhost` really is the loopback, so a name that was public at the check
    // would be too at the connection if the socket resolved it again
    it('does not follow a name to a private address after the check', async () => {
      const { processor } = setup({
        env: { WEBHOOK_PRIVATE_HOST_ALLOWLIST: '' },
        webhooks: [webhook({ url: `http://localhost:${port}/in` })]
      })

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

      expect(received).toHaveLength(0)
    })

    it('applies a URL that changed since the last attempt', async () => {
      // A port nothing listens on: the second attempt must fail on the connection, never reach the
      // network (a real address here would leave a connect pending when the spec ends)
      const closedPort = await unusedPort()
      const { processor, attempts } = setup({
        webhooks: [
          webhook({ url: 'http://10.0.0.5/in' }),
          webhook({ url: `http://${LOOPBACK}:${closedPort}/in` })
        ]
      })

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
      expect(attempts[0]?.error).toContain('not allowed')
      await expect(processor.process(job({ attemptsMade: 1 }))).rejects.toBeInstanceOf(
        DeliveryAttemptFailed
      )

      // The second attempt went to the new URL and not to the old one
      expect(attempts[1]?.error).toBe('The connection failed (ECONNREFUSED)')
    })
  })

  describe('what is read at each attempt', () => {
    it('signs a retry with the secret the webhook has now', async () => {
      answer = index => ({ status: index === 0 ? 500 : 200 })
      const { processor } = setup({ webhooks: [webhook(), webhook({ secret: 'whsec_rotated' })] })

      await expect(processor.process(job())).rejects.toThrow()
      await processor.process(job({ attemptsMade: 1 }))

      const [first, second] = received as [Received, Received]
      const sign = (secret: string, request: Received): string =>
        signWebhook(secret, Number(request.headers['x-gateway-timestamp']), request.body)
      expect(first.headers['x-gateway-signature']).toBe(sign(SECRET, first))
      expect(second.headers['x-gateway-signature']).toBe(sign('whsec_rotated', second))
      expect(second.headers['x-gateway-signature']).not.toBe(sign(SECRET, second))
    })

    it('drops the job of a webhook that was deleted, as done', async () => {
      const { processor, attempts, recordAttempt, metrics } = setup({ webhooks: [undefined] })

      await expect(processor.process(job())).resolves.toBe('dropped')

      expect(received).toHaveLength(0)
      expect(recordAttempt).not.toHaveBeenCalled()
      expect(attempts).toEqual([])
      expect(await results(metrics)).toEqual({ dropped: 1 })
    })

    it('waits for a database that is down instead of spending an attempt on it', async () => {
      const { processor, require, recordAttempt, failUnqueued } = setup()
      require.mockRejectedValueOnce(Object.assign(new Error('down'), { name: 'DatabaseDownError' }))
      const waiting = job({ attemptsMade: 2 })

      const random = jest.spyOn(Math, 'random').mockReturnValue(0.5)
      const now = Date.now()
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now)

      await expect(processor.process(waiting, 'token-1')).rejects.toBeInstanceOf(DelayedError)

      random.mockRestore()
      clock.mockRestore()

      const [until, token] = (waiting.moveToDelayed as jest.Mock).mock.calls[0] as [number, string]
      // 5 s plus a jitter of up to 5 s more: 0.5 of it is 2.5 s
      expect(until - now).toBe(7500)
      expect(token).toBe('token-1')
      expect(received).toHaveLength(0)
      expect(recordAttempt).not.toHaveBeenCalled()
      expect(failUnqueued).not.toHaveBeenCalled()
      // The slot of the webhook was given back: the next pass is not deferred for being at the limit
      await expect(processor.process(job())).resolves.toBe('delivered')
    })

    it('gives up a qr or a code that expired while the database was down', async () => {
      const { processor, require, failUnqueued } = setup()
      require.mockRejectedValueOnce(Object.assign(new Error('down'), { name: 'DatabaseDownError' }))
      const expired = job({
        data: {
          deliveryId: 'd1',
          webhookId: 'w1',
          envelope: { ...envelope(), event: 'qr', timestamp: '2026-01-01T00:00:00.000Z' }
        }
      })

      await expect(processor.process(expired)).resolves.toBe('dropped')

      expect(expired.moveToDelayed).not.toHaveBeenCalled()
      expect(failUnqueued).toHaveBeenCalledWith('d1', expect.stringContaining('credential'))
      expect(received).toHaveLength(0)
    })

    it('fails the read of the webhook so BullMQ retries it', async () => {
      const { processor, require } = setup()
      require.mockRejectedValueOnce(new Error('database down'))

      await expect(processor.process(job())).rejects.toThrow('database down')
      expect(received).toHaveLength(0)
    })
  })

  describe('a webhook that is disabled', () => {
    it('does not send an event, and leaves the delivery as a dead letter that can be retried', async () => {
      const { processor, failUnqueued, recordAttempt, metrics } = setup({
        webhooks: [webhook({ enabled: false })]
      })

      await expect(processor.process(job())).resolves.toBe('dropped')

      expect(received).toHaveLength(0)
      expect(recordAttempt).not.toHaveBeenCalled()
      expect(failUnqueued).toHaveBeenCalledWith('d1', 'The webhook is disabled')
      expect(await results(metrics)).toEqual({ dropped: 1 })
    })

    it('still sends a ping, so a receiver can be checked before it is turned on', async () => {
      const { processor } = setup({ webhooks: [webhook({ enabled: false })] })
      const ping = envelope({ event: 'ping', seq: 0, data: {} })

      await expect(
        processor.process(job({ data: { deliveryId: 'd1', webhookId: 'w1', envelope: ping } }))
      ).resolves.toBe('delivered')

      expect(received).toHaveLength(1)
      expect(received[0]?.headers['x-gateway-event']).toBe('ping')
      expect(received[0]?.headers['x-gateway-seq']).toBe('0')
    })
  })

  describe('the delivery row', () => {
    it('delivers a job whose row could not be stored, and records nothing', async () => {
      const { processor, row, recordAttempt, metrics } = setup()
      row.current = null

      await expect(processor.process(job())).resolves.toBe('delivered')

      expect(received).toHaveLength(1)
      expect(recordAttempt).toHaveBeenCalledTimes(1)
      expect(await results(metrics)).toEqual({ success: 1 })
    })

    it('still retries a failure of a job without a row', async () => {
      answer = () => ({ status: 500 })
      const { processor, row } = setup()
      row.current = null

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
    })

    it('never sends a delivery that is already delivered', async () => {
      const { processor, row, recordAttempt } = setup()
      row.current = { id: 'd1', webhookId: 'w1', status: 'success' }

      await expect(processor.process(job())).resolves.toBe('dropped')

      expect(received).toHaveLength(0)
      expect(recordAttempt).not.toHaveBeenCalled()
    })

    // Only the gateway queues jobs, but a job that names one webhook for the delivery of another
    // must not send the event to the first nor write the result on the second
    it('drops a job whose delivery belongs to another webhook', async () => {
      const { processor, row, recordAttempt } = setup()
      row.current = { id: 'd1', webhookId: 'other', status: 'pending' }

      await expect(processor.process(job())).resolves.toBe('dropped')

      expect(received).toHaveLength(0)
      expect(recordAttempt).not.toHaveBeenCalled()
    })

    it('does not retry a delivery that arrived because the row could not be written', async () => {
      const { processor, recordAttempt } = setup()
      recordAttempt.mockRejectedValueOnce(new Error('database down'))

      await expect(processor.process(job())).resolves.toBe('delivered')

      expect(received).toHaveLength(1)
      expect(logged.join('\n')).toContain('could not be recorded')
    })

    describe('writing the result', () => {
      const transient = (): Error => {
        const error = new Error('connection lost')
        error.name = 'TransientDatabaseError'
        return error
      }

      // Full jitter picks a delay in [0, ceiling]: zero keeps the suite fast without faking timers
      beforeEach(() => {
        jest.spyOn(Math, 'random').mockReturnValue(0)
      })

      it('writes again when the first write fails with a transient error, and the job ends well', async () => {
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValueOnce(transient())

        await expect(processor.process(job())).resolves.toBe('delivered')

        expect(recordAttempt).toHaveBeenCalledTimes(2)
        expect(logged.join('\n')).not.toContain('could not be recorded')
      })

      it('tries six times in all, then gives up without throwing and says only the kind of error', async () => {
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValue(transient())

        await expect(processor.process(job())).resolves.toBe('delivered')

        expect(recordAttempt).toHaveBeenCalledTimes(6)
        const log = logged.filter(line => line.includes('could not be recorded'))
        expect(log).toHaveLength(1)
        expect(log[0]).toContain('TransientDatabaseError')
        expect(log[0]).not.toContain('connection lost')
      })

      const lost = (): Error => {
        const error = new Error('connection lost after the commit')
        error.name = 'LostConnectionError'
        return error
      }

      // A delivered row never changes again, so writing the success twice cannot count it twice
      it('writes a success again after a connection lost with the outcome unknown', async () => {
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValueOnce(lost())

        await expect(processor.process(job())).resolves.toBe('delivered')

        expect(recordAttempt).toHaveBeenCalledTimes(2)
        expect(recordAttempt.mock.calls[1]?.[3]).toBeUndefined()
      })

      // The attempts the row had when the job read it tell a write that landed from one that did not
      it('writes a failure again after a lost connection, bound to the attempts the row had', async () => {
        answer = () => ({ status: 500 })
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValueOnce(lost())

        await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

        expect(recordAttempt).toHaveBeenCalledTimes(2)
        expect(recordAttempt.mock.calls.map(call => call[3])).toEqual([2, 2])
      })

      it('does not write a failure again after a lost connection when the row could not be read', async () => {
        answer = () => ({ status: 500 })
        const { processor, recordAttempt, findById } = setup()
        findById.mockRejectedValue(new Error('database down'))
        recordAttempt.mockRejectedValue(lost())

        await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

        expect(recordAttempt).toHaveBeenCalledTimes(1)
      })

      // The close waits for the jobs in hand, but not for a long run of pauses
      it('writes three times at most once the worker is closing', async () => {
        const { processor, recordAttempt } = setup()
        processor.onModuleInit()
        recordAttempt.mockImplementation(async () => {
          await processor.onModuleDestroy()
          throw transient()
        })

        await expect(processor.process(job())).resolves.toBe('delivered')

        expect(recordAttempt).toHaveBeenCalledTimes(3)
      })

      // Someone else counted an attempt meanwhile: the row keeps its old error until the sweep
      it('says so when the write of a failure changes nothing at the first try', async () => {
        answer = () => ({ status: 500 })
        const { processor, recordAttempt } = setup()
        recordAttempt.mockResolvedValueOnce(false)

        await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

        expect(logged.join('\n')).toContain('was not written over a row that changed')
      })

      it('says nothing when a repeated write finds the first one made', async () => {
        answer = () => ({ status: 500 })
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValueOnce(lost()).mockResolvedValueOnce(false)

        await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

        expect(logged.join('\n')).not.toContain('was not written over')
      })

      it('does not write again after an error that waiting cannot cure', async () => {
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValue(new Error('invalid input'))

        await expect(processor.process(job())).resolves.toBe('delivered')

        expect(recordAttempt).toHaveBeenCalledTimes(1)
      })

      it('writes the failure of an attempt again too, and still has BullMQ retry the job', async () => {
        answer = () => ({ status: 500 })
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValueOnce(transient())

        await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)

        expect(recordAttempt).toHaveBeenCalledTimes(2)
      })

      it('waits less than four seconds in all, even with the longest pauses', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0.999999)
        const { processor, recordAttempt } = setup()
        recordAttempt.mockRejectedValue(transient())
        // The pauses are recorded, not slept: a measure of the real clock would count the load of the
        // machine as waiting
        const pauses: number[] = []
        jest.spyOn(retryModule, 'retry').mockImplementation((operation, options) =>
          realRetry(operation, {
            ...options,
            sleep: ms => {
              pauses.push(ms)
              return Promise.resolve()
            }
          })
        )

        await processor.process(job())

        expect(recordAttempt).toHaveBeenCalledTimes(6)
        expect(pauses).toEqual([100, 200, 400, 800, 1600])
        expect(pauses.reduce((total, ms) => total + ms, 0)).toBeLessThan(4000)
      })
    })

    it('reports the failure even when the row cannot be written', async () => {
      answer = () => ({ status: 500 })
      const { processor, recordAttempt } = setup()
      recordAttempt.mockRejectedValueOnce(new Error('database down'))

      await expect(processor.process(job())).rejects.toBeInstanceOf(DeliveryAttemptFailed)
    })

    it('does not touch the sequence of the session', async () => {
      const { processor } = setup()
      const ping = envelope({ event: 'ping', seq: 0, data: {} })

      await processor.process(job({ data: { deliveryId: 'd1', webhookId: 'w1', envelope: ping } }))

      // The processor has no handle on the counter of the session: a ping carries seq 0 as is
      expect(JSON.parse((received[0] as Received).body)).toMatchObject({ event: 'ping', seq: 0 })
    })
  })

  // The events of a webhook can change while a delivery waits: without `qr` or `code`, a key that
  // may not name them can point the webhook elsewhere
  describe('an event the webhook no longer names', () => {
    const queued = (event: string) =>
      job({ data: { deliveryId: 'd1', webhookId: 'w1', envelope: envelope({ event, data: {} }) } })

    it.each([
      ['message', ['call']],
      ['qr', ['*']],
      ['code', ['*', 'qr']]
    ])('does not send a %s to a webhook of %j, and leaves a dead letter', async (event, events) => {
      const { processor, failUnqueued } = setup({ webhooks: [webhook({ events })] })

      await expect(processor.process(queued(event))).resolves.toBe('dropped')

      expect(received).toHaveLength(0)
      expect(failUnqueued).toHaveBeenCalledWith('d1', 'The webhook no longer receives this event')
    })

    it('still sends a ping', async () => {
      const { processor } = setup({ webhooks: [webhook({ events: ['call'] })] })

      await expect(processor.process(queued('ping'))).resolves.toBe('delivered')
    })
  })

  describe('events stored without their credential', () => {
    it.each([
      ['qr', { qr: REDACTED }],
      ['code', { code: REDACTED }]
    ])('does not send a %s that carries only the redaction', async (name, data) => {
      const { processor, failUnqueued } = setup({ webhooks: [webhook({ events: [name] })] })

      await expect(
        processor.process(
          job({
            data: { deliveryId: 'd1', webhookId: 'w1', envelope: envelope({ event: name, data }) }
          })
        )
      ).resolves.toBe('dropped')

      expect(received).toHaveLength(0)
      expect(failUnqueued).toHaveBeenCalledWith('d1', expect.stringContaining('credential'))
    })

    it('sends the real qr of an automatic retry', async () => {
      const { processor } = setup({ webhooks: [webhook({ events: ['qr'] })] })

      await processor.process(
        job({
          data: {
            deliveryId: 'd1',
            webhookId: 'w1',
            envelope: envelope({ event: 'qr', data: { qr: '2@real-qr-payload' } })
          }
        })
      )

      expect(received).toHaveLength(1)
    })
  })

  describe('a job that is not a delivery', () => {
    it.each([
      ['no webhook', { deliveryId: 'd1', envelope: envelope() }],
      ['no envelope', { deliveryId: 'd1', webhookId: 'w1' }],
      ['a string', 'deliver']
    ])('is not retried: %s', async (_label, data) => {
      const { processor } = setup()

      await expect(processor.process(job({ data }))).rejects.toBeInstanceOf(UnrecoverableError)
      expect(received).toHaveLength(0)
    })
  })

  describe('what the logs and the row may say', () => {
    it('never writes the secret, the signature, the URL or the payload', async () => {
      answer = () => ({ status: 500 })
      const { processor, attempts } = setup({
        webhooks: [webhook({ url: `http://${LOOPBACK}:${port}/hook/path-token-123` })]
      })

      await expect(processor.process(job())).rejects.toThrow()
      const { headers } = received[0] as Received
      const signature = headers['x-gateway-signature'] as string
      const second = headers['x-gateway-signature-v2'] as string

      const everything = JSON.stringify([logged, attempts])
      for (const secretThing of [
        SECRET,
        signature,
        signature.slice(7),
        second.slice(7),
        'path-token-123',
        SENTINEL
      ]) {
        expect(everything).not.toContain(secretThing)
      }
    })
  })

  describe('the worker', () => {
    const start = (options: Parameters<typeof setup>[0] = {}) => {
      const ctx = setup(options)
      ctx.processor.onModuleInit()
      const worker = workers[0]
      if (worker === undefined) throw new Error('no worker was created')
      return { ...ctx, worker }
    }

    it('takes the deliveries of the queue with the configured concurrency and a lock longer than a request', () => {
      const { worker } = start({
        env: { WEBHOOK_WORKER_CONCURRENCY: '4', WEBHOOK_TIMEOUT_MS: '60000' }
      })

      expect(worker.name).toBe('webhook-deliveries')
      expect(worker.options['concurrency']).toBe(4)
      // An attempt cut by a deploy, and by the next, is still made again
      expect(worker.options['maxStalledCount']).toBe(5)
      expect(worker.options['lockDuration']).toBeGreaterThan(60000)
      expect(worker.options['connection']).toEqual({})
    })

    it('keeps the default lock for the default timeout', () => {
      const { worker } = start()

      expect(worker.options['lockDuration']).toBeGreaterThanOrEqual(30000)
    })

    it('sends the last failure to the dead letters even when the attempt could not record it', () => {
      const { worker, failUnqueued } = start()
      const onFailed = worker.handlers.get('failed') as (j: unknown, e: Error) => void

      onFailed(
        { ...job({ attemptsMade: 3, attempts: 3 }), id: '1' },
        new Error('job stalled more than allowable limit')
      )

      expect(failUnqueued).toHaveBeenCalledWith('d1', 'The delivery could not be completed')
    })

    it('leaves a failure that will be retried alone', () => {
      const { worker, failUnqueued } = start()
      const onFailed = worker.handlers.get('failed') as (j: unknown, e: Error) => void

      onFailed({ ...job({ attemptsMade: 1, attempts: 3 }), id: '1' }, new Error('x'))

      expect(failUnqueued).not.toHaveBeenCalled()
    })

    it('survives a failure with no job and a row that cannot be updated', async () => {
      const { worker, failUnqueued } = start()
      const onFailed = worker.handlers.get('failed') as (j: unknown, e: Error) => void
      failUnqueued.mockRejectedValueOnce(new Error('database down'))

      onFailed(undefined, new Error('x'))
      onFailed(job({ attemptsMade: 3, attempts: 3 }), new Error('x'))
      // The handler does not return its work: let it finish, and see that nothing was left unhandled
      await new Promise(resolve => setImmediate(resolve))

      expect(failUnqueued).toHaveBeenCalledTimes(1)
      expect(logged.join('\n')).toContain('could not be marked failed')
    })

    it('tells the queue about every job that will not run again, and only those', () => {
      const { worker, ended } = start()
      const onFailed = worker.handlers.get('failed') as (j: unknown, e: Error) => void
      const onCompleted = worker.handlers.get('completed') as (j: unknown) => void
      const retried = { ...job({ attemptsMade: 1, attempts: 3 }), id: '1' }
      const gaveUp = { ...job({ attemptsMade: 3, attempts: 3 }), id: '2', finishedOn: 5 }
      const done = { ...job(), id: '3', finishedOn: 6 }

      onFailed(retried, new Error('x'))
      onFailed(gaveUp, new Error('x'))
      onCompleted(done)

      expect(ended.mock.calls.map(([ran]) => ran)).toEqual([gaveUp, done])
    })

    it('logs the errors of the worker, which would otherwise be uncaught', () => {
      const { worker } = start()
      const onError = worker.handlers.get('error') as (e: Error) => void

      onError(new Error('redis down'))

      expect(logged.join('\n')).toContain('redis down')
    })

    it('closes the worker when the module is destroyed', async () => {
      const { processor } = start()

      await processor.onModuleDestroy()

      expect(workerClose).toHaveBeenCalledTimes(1)
    })

    it('forces the close when the job in hand does not finish', async () => {
      jest.useFakeTimers()
      try {
        const { processor } = start()
        workerClose.mockImplementationOnce(() => new Promise<void>(() => undefined))

        const closing = processor.onModuleDestroy()
        await jest.advanceTimersByTimeAsync(60_000)
        await closing

        expect(workerClose).toHaveBeenLastCalledWith(true)
      } finally {
        jest.useRealTimers()
      }
    })

    it('warns at start when the address check is lifted', () => {
      start({ env: { ALLOW_PRIVATE_WEBHOOK_TARGETS: 'true' } })

      expect(logged.join('\n')).toContain('ALLOW_PRIVATE_WEBHOOK_TARGETS')
    })

    it('does not warn when the address check is on', () => {
      start()

      expect(logged.join('\n')).not.toContain('ALLOW_PRIVATE_WEBHOOK_TARGETS')
    })
  })
})
