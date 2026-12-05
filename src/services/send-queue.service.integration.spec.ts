import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import { Logger } from '@nestjs/common'
import { Job, Queue, Worker } from 'bullmq'
import type { ChainableCommander } from 'ioredis'

import { REAL_ENV, TEST_ENV } from '../../tests/helpers/env.js'
import { buildMessageDto, FakeWhatsAppClient } from '../../tests/helpers/fake-whatsapp-client.js'
import { ConflictError, NotFoundError, ServiceBusyError } from '../common/errors.js'
import { parseEnv } from '../config/env.schema.js'
import type { IdempotencyRepository } from '../database/repositories/idempotency.repository.js'
import type { SessionsRepository } from '../database/repositories/sessions.repository.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import { RedisService } from '../infra/redis/redis.service.js'
import type { PolicyDecision, PolicyRule } from '../types/send-policy.dto.js'
import type { EventPipelineService } from '../whatsapp/event-pipeline.service.js'
import type { SessionManager } from '../whatsapp/session-manager.service.js'
import { WaOperationError } from '../whatsapp/wa-errors.js'
import type { WatchdogService } from '../whatsapp/watchdog.service.js'

import type { SendIntent, SendPolicyService } from './send-policy.service.js'
import type { NewSendJob, SendJobData } from './send-queue.job.js'
import { SendJobProcessor } from './send-queue.processor.js'
import { SendQueueService, sendQueueName } from './send-queue.service.js'

const redisUrl = REAL_ENV.REDIS_URL
if (redisUrl === undefined) throw new Error('REDIS_URL is required by the integration suites')

const CHAT = '5215500000002@c.us'
const ALLOW: PolicyDecision = { decision: 'allow' }

const until = async (
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 5000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

interface Published {
  sessionId: string
  event: string
  data: Record<string, unknown>
}

describe('send queue (integration)', () => {
  const sessionId = `queue-${randomUUID().slice(0, 8)}`
  let client: FakeWhatsAppClient
  let ready: boolean
  let exists: boolean
  // What `whenLoaded` of the fake SessionManager returns: the boot has read the rows or not yet
  let loaded: Promise<void>
  let whenLoaded: () => Promise<void>
  let published: Published[]
  let removed: ((id: string) => Promise<void>) | undefined
  let policy: {
    admit: jest.Mock<Promise<PolicyDecision>>
    recordOutcome: jest.Mock<Promise<boolean>>
    forget: jest.Mock<Promise<void>>
  }
  let idempotency: {
    complete: jest.Mock<Promise<boolean>>
    fail: jest.Mock<Promise<boolean>>
    deleteBySession: jest.Mock<Promise<number>>
  }
  const open: { service: SendQueueService; redis: RedisService }[] = []
  // What each service told the memory guard to ask
  const busyChecks: ((id: string) => boolean)[] = []

  const config = (env: Record<string, string> = {}): ReturnType<typeof parseEnv> =>
    parseEnv({
      ...TEST_ENV,
      REDIS_URL: redisUrl,
      SEND_MIN_INTERVAL_MS: '0',
      SEND_JITTER_MS: '0',
      SEND_NOT_READY_RETRY_MS: '100',
      SEND_BREAKER_THRESHOLD: '2',
      SEND_BREAKER_COOLDOWN_MS: '400',
      ...env
    })

  // A new service over the same Redis: what a restarted process has
  const boot = async (
    env: Record<string, string> = {},
    onMetric?: () => void,
    atBoot: { id: string }[] = [{ id: sessionId }]
  ): Promise<SendQueueService> => {
    const settings = config(env)
    const redis = new RedisService(settings)
    const sessions = {
      whenLoaded: () => whenLoaded(),
      status: () => {
        if (!exists) throw new NotFoundError('NOT_FOUND', 'no session')
        return 'ready'
      },
      requireReady: () => {
        // As the real one: the status is read first, so an unknown session is NOT_FOUND
        if (!exists) throw new NotFoundError('NOT_FOUND', 'no session')
        if (!ready) throw new ConflictError('SESSION_NOT_READY', 'not ready')
        return client
      },
      onDiscard: jest.fn((listener: (id: string) => Promise<void>) => {
        removed = listener
        return () => undefined
      })
    } as unknown as SessionManager
    const rows = {
      list: () => Promise.resolve(atBoot)
    } as unknown as SessionsRepository
    const pipeline = {
      publish: (id: string, event: string, data: Record<string, unknown>) => {
        published.push({ sessionId: id, event, data })
        return Promise.resolve()
      }
    } as unknown as EventPipelineService
    const metrics = brokenMetrics(onMetric)
    const service = new SendQueueService(
      settings,
      redis,
      sessions,
      rows,
      policy as unknown as SendPolicyService,
      pipeline,
      metrics,
      {
        addBusyCheck: (check: (id: string) => boolean) => {
          busyChecks.push(check)
        }
      } as unknown as WatchdogService,
      idempotency as unknown as IdempotencyRepository
    )
    metricsOf.set(service, metrics)
    open.push({ service, redis })
    await service.onModuleInit()
    return service
  }

  const metricsOf = new WeakMap<SendQueueService, MetricsService>()

  const depthOf = async (service: SendQueueService): Promise<number | undefined> => {
    const gauge = await metricsOf.get(service)?.metrics.sendQueueDepth.get()
    return gauge?.values.find(value => value.labels['session'] === sessionId)?.value
  }

  // The metrics of the service booted last
  let measured = new MetricsService()

  const refusals = async (): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await measured.metrics.sendRefused.get()).values
        .filter(value => value.value > 0)
        .map(value => [String(value.labels.reason), value.value])
    )

  const brokenMetrics = (onMetric?: () => void): MetricsService => {
    const metrics = new MetricsService()
    measured = metrics
    if (onMetric) jest.spyOn(metrics.metrics.sends, 'inc').mockImplementation(onMetric)
    return metrics
  }

  const shutdown = async (service: SendQueueService): Promise<void> => {
    const entry = open.find(item => item.service === service)
    await service.onModuleDestroy()
    await entry?.redis.onApplicationShutdown()
    open.splice(open.indexOf(entry as (typeof open)[number]), 1)
  }

  const text = (body: string, extra: Partial<NewSendJob> = {}): NewSendJob => ({
    sessionId,
    chatId: CHAT,
    content: { type: 'text', body },
    ...extra
  })

  const withQueue = async <T>(id: string, work: (queue: Queue) => Promise<T>): Promise<T> => {
    const redis = new RedisService(config())
    const queue = new Queue(sendQueueName(id), { connection: redis.client })
    try {
      return await work(queue)
    } finally {
      await queue.close()
      await redis.onApplicationShutdown()
    }
  }

  const dataOf = (jobId: string): Promise<SendJobData | undefined> =>
    withQueue(sessionId, async queue => {
      const job = await queue.getJob(jobId)
      return job?.data as SendJobData | undefined // reason: the only data of these queues
    })

  const stateOf = (id: string, jobId: string): Promise<string> =>
    withQueue(id, queue => queue.getJobState(jobId))

  // What 30 s without a renewal do to the job of a worker that let it go: the lock expires and the
  // stalled check of the next worker puts it back. Run here by a worker that takes no job.
  const expireLock = (id: string, jobId: string): Promise<void> =>
    withQueue(id, async queue => {
      const redis = new RedisService(config())
      await redis.client.del(queue.toKey(`${jobId}:lock`), queue.toKey('stalled-check'))
      const checker = new Worker(sendQueueName(id), () => Promise.resolve(), {
        connection: redis.client,
        autorun: false,
        stalledInterval: 100
      })
      try {
        await checker.startStalledCheckTimer()
        await until(async () => (await queue.getJobState(jobId)) !== 'active')
      } finally {
        await checker.close()
        await redis.onApplicationShutdown()
      }
    })

  const sentBodies = (): string[] =>
    client.callsOf('sendMessage').map(call => (call.args[1] as { body: string }).body)

  beforeEach(() => {
    client = new FakeWhatsAppClient(sessionId)
    ready = true
    exists = true
    loaded = Promise.resolve()
    whenLoaded = () => loaded
    published = []
    idempotency = {
      complete: jest.fn<Promise<boolean>, []>().mockResolvedValue(true),
      fail: jest.fn<Promise<boolean>, []>().mockResolvedValue(true),
      deleteBySession: jest.fn<Promise<number>, [string]>().mockResolvedValue(0)
    }
    policy = {
      admit: jest.fn<Promise<PolicyDecision>, []>().mockResolvedValue(ALLOW),
      recordOutcome: jest.fn<Promise<boolean>, []>().mockResolvedValue(false),
      forget: jest.fn<Promise<void>, [string]>().mockResolvedValue(undefined)
    }
  })

  afterEach(async () => {
    for (const { service } of [...open]) await shutdown(service)
    const redis = new RedisService(config())
    const queue = new Queue(sendQueueName(sessionId), { connection: redis.client })
    await queue.obliterate({ force: true })
    await queue.close()
    await redis.onApplicationShutdown()
  })

  it('sends the jobs of a chat in the order they were accepted', async () => {
    const service = await boot()
    ready = false
    const bodies = ['uno', 'dos', 'tres', 'cuatro', 'cinco']
    for (const body of bodies) await service.submit(text(body))
    ready = true

    await until(() => sentBodies().length === bodies.length)
    expect(sentBodies()).toEqual(bodies)
  })

  // A worker keeps the async context it was made in, and `nestjs-pino` keeps the request there:
  // opened by the first send of a session, every line of its lane would carry that `req`
  it('runs the worker of a lane outside the context of the send that opened it', async () => {
    const request = new AsyncLocalStorage<string>()
    const seen: (string | undefined)[] = []
    // No session row at boot, so the lane is opened by the send
    const service = await boot({}, undefined, [])
    await until(() => open.at(-1)?.redis.client.status === 'ready')
    policy.admit.mockImplementation(() => {
      seen.push(request.getStore())
      return Promise.resolve(ALLOW)
    })

    await request.run('POST /messages', () => service.submit(text('uno'), { waitMs: 5000 }))

    expect(sentBodies()).toEqual(['uno'])
    expect(seen).toEqual([undefined])
  })

  it('does not hold the order when the policy delays the first job', async () => {
    const service = await boot()
    policy.admit.mockResolvedValueOnce({
      decision: 'delay',
      delayMs: 300,
      rule: 'session_per_minute'
    })
    await service.submit(text('primero'))
    // Of another chat: nothing but the wait in the lane keeps it behind the delayed one
    await service.submit(text('segundo', { chatId: '5215500000009@c.us' }))

    await until(() => sentBodies().length === 2)
    expect(sentBodies()).toEqual(['primero', 'segundo'])
    expect(policy.admit).toHaveBeenCalledTimes(3)
  })

  describe('a cold send held by the policy', () => {
    const OTHER_CHAT = '5215500000003@c.us'
    const COLD_RULES: PolicyRule[] = ['quiet_hours', 'cold_send_gap']

    // The first admission of COLD_CHAT is delayed for `delayMs`, the rest are allowed
    const holdFirstColdSend = (coldChat: string, delayMs: number, rule: PolicyRule): void => {
      let held = false
      policy.admit.mockImplementation((intent: { chatId: string }) => {
        if (intent.chatId === coldChat && !held) {
          held = true
          return Promise.resolve({ decision: 'delay', delayMs, rule })
        }
        return Promise.resolve(ALLOW)
      })
    }

    it.each(COLD_RULES)(
      'does not block the sends to other chats of the session (%s)',
      async rule => {
        const service = await boot()
        holdFirstColdSend(OTHER_CHAT, 60_000, rule)

        const cold = await service.submit(text('frio', { chatId: OTHER_CHAT }))
        await service.submit(text('tibio'))

        await until(() => sentBodies().includes('tibio'))
        expect(sentBodies()).toEqual(['tibio'])
        await expect(service.status(sessionId, cold.jobId)).resolves.toMatchObject({
          status: 'queued'
        })
      }
    )

    it('sends it once the hold ends', async () => {
      const service = await boot()
      holdFirstColdSend(OTHER_CHAT, 400, 'quiet_hours')

      await service.submit(text('frio', { chatId: OTHER_CHAT }))
      await service.submit(text('tibio'))

      await until(() => sentBodies().length === 2)
      expect(sentBodies()).toEqual(['tibio', 'frio'])
    })

    it('keeps the order of the messages of the cold chat itself', async () => {
      const service = await boot()
      holdFirstColdSend(OTHER_CHAT, 400, 'cold_send_gap')

      await service.submit(text('frio 1', { chatId: OTHER_CHAT }))
      await service.submit(text('frio 2', { chatId: OTHER_CHAT }))
      await service.submit(text('frio 3', { chatId: OTHER_CHAT }))

      await until(() => sentBodies().length === 3)
      expect(sentBodies()).toEqual(['frio 1', 'frio 2', 'frio 3'])
    })

    it('puts the later messages of the cold chat aside until the held one is due, not once a second', async () => {
      const service = await boot()
      holdFirstColdSend(OTHER_CHAT, 3000, 'cold_send_gap')
      const aside = jest.spyOn(Job.prototype, 'moveToDelayed')
      const startedAt = Date.now()

      await service.submit(text('frio 1', { chatId: OTHER_CHAT }))
      await service.submit(text('frio 2', { chatId: OTHER_CHAT }))
      await service.submit(text('frio 3', { chatId: OTHER_CHAT }))
      await until(() => aside.mock.calls.length >= 3)

      // Every put-aside is due about when the held job is (3 s), none a second ahead as before
      for (const [dueAt] of aside.mock.calls) expect(dueAt - startedAt).toBeGreaterThan(2000)
      expect(sentBodies()).toEqual([])
      await until(() => sentBodies().length === 3, 8000)
      expect(sentBodies()).toEqual(['frio 1', 'frio 2', 'frio 3'])
      aside.mockRestore()
    }, 15_000)

    it('lets the other chats pass while one waits long for its own pacing, in its order', async () => {
      const service = await boot()
      holdFirstColdSend(OTHER_CHAT, 5500, 'per_chat_per_minute')

      await service.submit(text('lento 1', { chatId: OTHER_CHAT }))
      await service.submit(text('lento 2', { chatId: OTHER_CHAT }))
      await service.submit(text('tibio'))

      await until(() => sentBodies().includes('tibio'))
      expect(sentBodies()).toEqual(['tibio'])
      await until(() => sentBodies().length === 3, 10_000)
      expect(sentBodies()).toEqual(['tibio', 'lento 1', 'lento 2'])
    }, 20_000)

    it('sends a paced reply from the lane when Redis refuses to move it out', async () => {
      const service = await boot()
      holdFirstColdSend(CHAT, 5500, 'per_chat_interval')
      const refused = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockRejectedValue(new Error('OOM command not allowed'))
      try {
        await service.submit(text('pausado'))
        await until(() => sentBodies().includes('pausado'), 12_000)
      } finally {
        refused.mockRestore()
      }

      expect(published.some(item => item.event === 'message_failed')).toBe(false)
    }, 20_000)

    it('still blocks the lane for a delay of the whole session, which every send shares', async () => {
      const service = await boot()
      holdFirstColdSend(CHAT, 400, 'session_per_minute')

      await service.submit(text('primero'))
      await service.submit(text('segundo', { chatId: OTHER_CHAT }))

      await until(() => sentBodies().length === 2)
      expect(sentBodies()).toEqual(['primero', 'segundo'])
    })
  })

  it('returns the outcome to a caller that waits and does not publish it as an event', async () => {
    const service = await boot()
    const result = await service.submit(text('hola'), { waitMs: 5000 })

    expect(result.outcome).toMatchObject({ ok: true })
    expect(published.filter(item => item.event.startsWith('message_'))).toEqual([])
    await expect(service.status(sessionId, result.jobId)).resolves.toMatchObject({ status: 'sent' })
  })

  it('answers 202 data when the wait runs out and publishes message_sent later', async () => {
    const service = await boot()
    ready = false
    const result = await service.submit(text('tarde', { idempotencyKey: 'k1' }), { waitMs: 150 })

    expect(result.outcome).toBeUndefined()
    await expect(service.status(sessionId, result.jobId)).resolves.toMatchObject({
      status: 'active'
    })
    ready = true
    await until(() => published.some(item => item.event === 'message_sent'))
    expect(published.find(item => item.event === 'message_sent')?.data).toMatchObject({
      jobId: result.jobId,
      idempotencyKey: 'k1'
    })
  })

  it('publishes message_failed with the error and the idempotency key', async () => {
    const service = await boot()
    policy.admit.mockResolvedValue({
      decision: 'reject',
      code: 'POLICY_BLOCKED',
      rule: 'cold_sends_disabled'
    })
    const { jobId } = await service.submit(text('no', { idempotencyKey: 'k2' }))

    await until(() => published.some(item => item.event === 'message_failed'))
    expect(published.find(item => item.event === 'message_failed')?.data).toMatchObject({
      jobId,
      idempotencyKey: 'k2',
      error: { code: 'POLICY_BLOCKED' }
    })
    await expect(service.status(sessionId, jobId)).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'POLICY_BLOCKED' }
    })
  })

  it('ends the idempotency key with the outcome of the job, sent or failed', async () => {
    const service = await boot()
    const sent = await service.submit(text('uno', { idempotencyKey: 'k-ok' }), { waitMs: 5000 })
    policy.admit.mockResolvedValue({
      decision: 'reject',
      code: 'POLICY_BLOCKED',
      rule: 'cold_sends_disabled'
    })
    await service.submit(text('dos', { idempotencyKey: 'k-bad' }), { waitMs: 5000 })

    expect(idempotency.complete).toHaveBeenCalledWith(sessionId, 'k-ok', {
      messageId: sent.outcome?.ok ? (sent.outcome.message?.id ?? null) : 'missing',
      response: sent.outcome
    })
    expect(idempotency.fail).toHaveBeenCalledWith(sessionId, 'k-bad', {
      response: {
        ok: false,
        error: expect.objectContaining({ code: 'POLICY_BLOCKED' }) as Record<string, unknown>
      }
    })
  })

  it('does not touch the idempotency table for a send without a key', async () => {
    const service = await boot()
    await service.submit(text('sin llave'), { waitMs: 5000 })

    expect(idempotency.complete).not.toHaveBeenCalled()
    expect(idempotency.fail).not.toHaveBeenCalled()
  })

  it('queues one job when the same jobId is submitted twice at once', async () => {
    const service = await boot()
    const [first, second] = await Promise.all([
      service.submit(text('una vez'), { jobId: 'fixed-id' }),
      service.submit(text('una vez'), { jobId: 'fixed-id' })
    ])

    expect(first.jobId).toBe(second.jobId)
    await until(() => sentBodies().length > 0)
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(sentBodies()).toEqual(['una vez'])
    expect(policy.admit).toHaveBeenCalledTimes(1)
  })

  it('still answers the caller when the idempotency write fails', async () => {
    const service = await boot()
    idempotency.complete.mockRejectedValue(new Error('postgres down'))

    const result = await service.submit(text('uno', { idempotencyKey: 'k-down' }), {
      waitMs: 5000
    })

    expect(result.outcome).toMatchObject({ ok: true })
  })

  it('records an UNKNOWN_OUTCOME against the key', async () => {
    const service = await boot()
    policy.admit.mockRejectedValue(new Error('boom'))

    const result = await service.submit(text('uno', { idempotencyKey: 'k-throw' }), {
      waitMs: 5000
    })

    expect(result.outcome).toMatchObject({ ok: false })
    expect(idempotency.fail).toHaveBeenCalledWith(sessionId, 'k-throw', {
      response: {
        ok: false,
        error: expect.objectContaining({ code: 'INTERNAL' }) as Record<string, unknown>
      }
    })
  })

  describe('durability', () => {
    it('keeps a queued message through a restart and sends it once', async () => {
      const first = await boot()
      ready = false
      const { jobId } = await first.submit(text('sobrevivo'))
      await shutdown(first)
      expect(sentBodies()).toEqual([])

      ready = true
      const second = await boot()
      await until(() => sentBodies().length === 1)
      await until(async () => (await second.status(sessionId, jobId)).status === 'sent')
      expect(sentBodies()).toEqual(['sobrevivo'])
    })

    it('takes no job before the boot has loaded the sessions, then sends it once', async () => {
      const first = await boot()
      ready = false
      const { jobId } = await first.submit(text('espero al arranque'))
      await shutdown(first)

      // The restarted process: the queue is open, the session rows are not read yet
      let finishLoading!: () => void
      loaded = new Promise<void>(resolve => {
        finishLoading = resolve
      })
      exists = false
      ready = false
      const second = await boot()
      await new Promise(resolve => setTimeout(resolve, 500))
      // Not consumed as a failure, not sent: the job is still owed
      expect(sentBodies()).toEqual([])
      expect(published.filter(item => item.event === 'message_failed')).toEqual([])

      exists = true
      ready = true
      finishLoading()
      await until(() => sentBodies().length === 1)
      await until(async () => (await second.status(sessionId, jobId)).status === 'sent')
      expect(sentBodies()).toEqual(['espero al arranque'])
    })

    it('starts the worker once the sessions load, after a boot read that failed', async () => {
      const first = await boot()
      ready = false
      await first.submit(text('tras el fallo'))
      await shutdown(first)

      let attempts = 0
      loaded = Promise.resolve()
      const failing = jest.fn(() =>
        ++attempts < 3 ? Promise.reject(new Error('db down')) : loaded
      )
      whenLoaded = failing
      ready = true
      await boot()
      await until(() => sentBodies().length === 1)
      expect(attempts).toBeGreaterThanOrEqual(3)
    })

    it('carries the time already waited across the restart that interrupted the wait', async () => {
      const first = await boot()
      ready = false
      const { jobId } = await first.submit(text('espero'))
      await new Promise(resolve => setTimeout(resolve, 250))
      await shutdown(first)

      const redis = new RedisService(config())
      const queue = new Queue<SendJobData>(sendQueueName(sessionId), { connection: redis.client })
      const job = (await queue.getJob(jobId)) as Job<SendJobData> | undefined
      expect(job?.data.waitedMs).toBeGreaterThanOrEqual(200)
      expect(await job?.getState()).toBe('delayed')
      await queue.close()
      await redis.onApplicationShutdown()
    })

    it('keeps what a send paid to the budgets until it ends, written before the dispatch mark', async () => {
      policy.admit.mockImplementationOnce((intent: SendIntent) => {
        intent.onSpent?.(1_000)
        return Promise.resolve({ decision: 'allow' })
      })
      const service = await boot()
      const { jobId } = await service.submit(text('tecleando', { humanize: { typing: 1500 } }))
      const dataOf = (): Promise<SendJobData | undefined> =>
        withQueue(sessionId, async queue => {
          const job = (await queue.getJob(jobId)) as Job<SendJobData> | undefined
          return job?.data
        })

      await until(async () => (await dataOf())?.budgetSpentAt === 1_000)
      expect((await dataOf())?.dispatchedAt).toBeUndefined()
      expect(sentBodies()).toEqual([])

      // A retry by hand of the ended job pays again
      await until(async () => {
        const data = await dataOf()
        return data !== undefined && data.budgetSpentAt === undefined
      })
      expect(sentBodies()).toEqual(['tecleando'])
    })

    it('ends a job that was being dispatched when the process died as UNKNOWN_OUTCOME', async () => {
      // The state a crash leaves: a job in Redis with the dispatch mark and no result
      const redis = new RedisService(config())
      const queue = new Queue<SendJobData>(sendQueueName(sessionId), { connection: redis.client })
      const job = await queue.add(
        'send',
        { ...text('quizá salió'), enqueuedAt: Date.now(), dispatchedAt: Date.now() - 500 },
        { jobId: randomUUID() }
      )
      await queue.close()
      await redis.onApplicationShutdown()

      const service = await boot()
      await until(async () => (await service.status(sessionId, job.id ?? '')).status === 'failed')

      expect(sentBodies()).toEqual([])
      await expect(service.status(sessionId, job.id ?? '')).resolves.toMatchObject({
        error: { code: 'UNKNOWN_OUTCOME' }
      })
      expect(published.find(item => item.event === 'message_failed')?.data).toMatchObject({
        error: { code: 'UNKNOWN_OUTCOME' }
      })
    })
  })

  describe('a job that throws', () => {
    it('answers the waiting caller with INTERNAL instead of leaving it hanging', async () => {
      const service = await boot()
      policy.admit.mockRejectedValue(new Error('postgres down'))
      const result = await service.submit(text('x'), { waitMs: 5000 })

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'INTERNAL' } })
      await expect(service.status(sessionId, result.jobId)).resolves.toMatchObject({
        status: 'failed',
        error: { code: 'INTERNAL' }
      })
    })

    it('announces message_failed when nobody waits', async () => {
      const service = await boot()
      policy.admit.mockRejectedValue(new Error('postgres down'))
      const { jobId } = await service.submit(text('x', { idempotencyKey: 'k9' }))

      await until(() => published.some(item => item.event === 'message_failed'))
      expect(published.find(item => item.event === 'message_failed')?.data).toMatchObject({
        jobId,
        idempotencyKey: 'k9',
        error: { code: 'INTERNAL' }
      })
    })

    it('does not feed a failure of the gateway to the breaker', async () => {
      const service = await boot()
      policy.admit.mockRejectedValue(new Error('postgres down'))
      for (let n = 0; n < 3; n += 1) await service.submit(text(`x${n}`), { waitMs: 5000 })

      expect(published.some(item => item.data['code'] === 'SEND_BREAKER_OPEN')).toBe(false)
    })
  })

  describe('the accounting around a job', () => {
    it('does not turn a message that went out into a failure when the metrics throw', async () => {
      const service = await boot({}, () => {
        throw new Error('registry broken')
      })
      const result = await service.submit(text('salió'), { waitMs: 5000 })

      expect(result.outcome).toMatchObject({ ok: true })
      expect(sentBodies()).toEqual(['salió'])
      await expect(service.status(sessionId, result.jobId)).resolves.toMatchObject({
        status: 'sent'
      })
    })
  })

  describe('the order stamp of a job', () => {
    it('grows even when the clock stands still or steps back', async () => {
      const service = await boot()
      const stamp = (service as unknown as { nextStamp: () => number }).nextStamp.bind(service)
      const now = jest.spyOn(Date, 'now')
      try {
        now.mockReturnValue(5_000)
        const same = [stamp(), stamp(), stamp()]
        now.mockReturnValue(1_000)
        const back = stamp()

        expect(same).toEqual([5_000, 5_001, 5_002])
        expect(back).toBe(5_003)
      } finally {
        now.mockRestore()
      }
    })

    it('is the timestamp BullMQ keeps for the job, which the order check reads', async () => {
      const service = await boot()
      ready = false
      // A stamp far from the clock, so the timestamp BullMQ would take by itself is visibly different
      jest
        .spyOn(service as unknown as { nextStamp: () => number }, 'nextStamp')
        .mockReturnValue(9_000_000_000_000)
      const { jobId } = await service.submit(text('uno'))

      const redis = new RedisService(config())
      const queue = new Queue<SendJobData>(sendQueueName(sessionId), { connection: redis.client })
      const job = (await queue.getJob(jobId)) as Job<SendJobData> | undefined
      await queue.close()
      await redis.onApplicationShutdown()

      expect(job?.timestamp).toBe(9_000_000_000_000)
      expect(job?.data.enqueuedAt).toBe(9_000_000_000_000)
    })
  })

  describe('a job the queue itself fails', () => {
    it('puts a job that never started aside again when Redis fails once during the shutdown, and sends it after', async () => {
      const first = await boot()
      ready = false
      await first.submit(text('atrapado'))
      await new Promise(resolve => setTimeout(resolve, 200))
      const blip = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockRejectedValueOnce(new Error('redis blip'))
      try {
        await shutdown(first)
      } finally {
        blip.mockRestore()
      }
      expect(published.some(item => item.event === 'message_failed')).toBe(false)

      ready = true
      await boot()
      await until(() => sentBodies().includes('atrapado'))
      expect(sentBodies()).toEqual(['atrapado'])
      expect(published.some(item => item.event === 'message_failed')).toBe(false)
    })

    it('stays put aside once, and is sent once, when the move to the delayed set took effect but its answer was lost', async () => {
      const first = await boot()
      ready = false
      await first.submit(text('atrapado'))
      await new Promise(resolve => setTimeout(resolve, 200))
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the job as `this` below
      const realMove = Job.prototype.moveToDelayed
      const lost = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockImplementationOnce(async function (
          this: Job,
          ...args: Parameters<Job['moveToDelayed']>
        ) {
          await realMove.apply(this, args)
          throw new Error('answer lost')
        })
      try {
        await shutdown(first)
      } finally {
        lost.mockRestore()
      }
      expect(published.some(item => item.event === 'message_failed')).toBe(false)

      ready = true
      await boot()
      await until(() => sentBodies().includes('atrapado'))
      expect(sentBodies()).toEqual(['atrapado'])
    })

    it('keeps a cold send held by the policy when Redis fails once while it leaves the lane', async () => {
      const service = await boot()
      let held = false
      policy.admit.mockImplementation(() => {
        if (held) return Promise.resolve(ALLOW)
        held = true
        return Promise.resolve({ decision: 'delay', delayMs: 300, rule: 'quiet_hours' })
      })
      const blip = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockRejectedValueOnce(new Error('redis blip'))

      await service.submit(text('frio'))
      await until(() => sentBodies().includes('frio'))

      blip.mockRestore()
      expect(published.some(item => item.event === 'message_failed')).toBe(false)
    })

    // Redis fails for longer than the tries: the job never started, so it must not be failed for it
    it('keeps a job it cannot put aside during the shutdown, and sends it once Redis finds it stalled', async () => {
      const first = await boot()
      ready = false
      const { jobId } = await first.submit(text('atrapado', { idempotencyKey: 'k7' }))
      await new Promise(resolve => setTimeout(resolve, 200))
      const broken = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockRejectedValue(new Error('redis blip'))
      try {
        await shutdown(first)
        // Tried a few times before it gave up
        expect(broken.mock.calls.length).toBeGreaterThan(1)
      } finally {
        broken.mockRestore()
      }
      expect(published).toEqual([])
      expect(await stateOf(sessionId, jobId)).toBe('active')

      await expireLock(sessionId, jobId)
      ready = true
      await boot()

      await until(() => sentBodies().includes('atrapado'))
      expect(sentBodies()).toEqual(['atrapado'])
      expect(published.some(item => item.event === 'message_failed')).toBe(false)
    })

    it('keeps a held cold job it cannot put aside, without failing it', async () => {
      const service = await boot()
      policy.admit.mockResolvedValue({ decision: 'delay', delayMs: 60_000, rule: 'quiet_hours' })
      const broken = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockRejectedValue(new Error('redis blip'))

      try {
        const { jobId } = await service.submit(text('frio'))
        await until(() => broken.mock.calls.length >= 3)
        await new Promise(resolve => setTimeout(resolve, 300))

        expect(published).toEqual([])
        expect(await stateOf(sessionId, jobId)).toBe('active')
      } finally {
        broken.mockRestore()
      }
    })
  })

  describe('a job left to the stalled check', () => {
    it('is not overtaken by a later message of its chat', async () => {
      const service = await boot()
      let held = false
      policy.admit.mockImplementation(() => {
        if (held) return Promise.resolve(ALLOW)
        held = true
        return Promise.resolve({ decision: 'delay', delayMs: 100, rule: 'quiet_hours' })
      })
      const broken = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockRejectedValueOnce(new Error('redis blip'))
        .mockRejectedValueOnce(new Error('redis blip'))
        .mockRejectedValueOnce(new Error('redis blip'))
      try {
        const { jobId } = await service.submit(text('primero'))
        await until(() => broken.mock.calls.length >= 3)
        await service.submit(text('segundo'))
        await new Promise(resolve => setTimeout(resolve, 500))
        expect(sentBodies()).toEqual([])

        await expireLock(sessionId, jobId)
        await until(() => sentBodies().length === 2)
        expect(sentBodies()).toEqual(['primero', 'segundo'])
      } finally {
        broken.mockRestore()
      }
    })
  })

  describe('a send with a deadline', () => {
    it('is not queued once the deadline has passed, and gives its place back', async () => {
      const service = await boot({ SEND_QUEUE_MAX_PER_SESSION: '1' })

      await expect(service.submit(text('tarde'), { deadline: Date.now() })).rejects.toMatchObject({
        code: 'PREPARATION_TIMEOUT',
        nothingQueued: true,
        details: { queued: false }
      })
      await service.submit(text('a tiempo'))
      await until(() => sentBodies().length === 1)
      expect(sentBodies()).toEqual(['a tiempo'])
    })

    it('waits for the result no longer than the deadline allows', async () => {
      const service = await boot()
      ready = false

      const answered = await service.submit(text('x'), {
        waitMs: 30_000,
        deadline: Date.now() + 500
      })

      expect(answered.outcome).toBeUndefined()
    })
  })

  describe('order across a restart, before and after the delay', () => {
    it('keeps the order when the restart is faster than the delay of the job put aside', async () => {
      const first = await boot()
      ready = false
      for (const body of ['a', 'b', 'c']) await first.submit(text(body))
      await new Promise(resolve => setTimeout(resolve, 250))
      await shutdown(first)

      ready = true
      await boot({ SEND_NOT_READY_RETRY_MS: '1500' })
      await until(() => sentBodies().length === 3, 15_000)
      expect(sentBodies()).toEqual(['a', 'b', 'c'])
    })

    it('still sends when the order check cannot read the queue, and says so', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      try {
        const service = await boot()
        const client = open.find(item => item.service === service)?.redis.client
        if (!client) throw new Error('no connection')
        jest.spyOn(client, 'lrange').mockRejectedValueOnce(new Error('redis blip'))
        const result = await service.submit(text('igual'), { waitMs: 5000 })

        expect(result.outcome).toMatchObject({ ok: true })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Order check failed'))
      } finally {
        warn.mockRestore()
      }
    })

    it('reads no job at all when the job is alone in the queue', async () => {
      const service = await boot()
      const client = open.find(item => item.service === service)?.redis.client
      if (!client) throw new Error('no connection')
      // The order check reads the stamp and the name of other jobs with HMGET, in a pipeline
      const pipelineOf = client.pipeline.bind(client)
      const reads: jest.SpyInstance[] = []
      jest.spyOn(client, 'pipeline').mockImplementation(() => {
        const pipeline = pipelineOf()
        reads.push(jest.spyOn(pipeline, 'hmget'))
        return pipeline
      })
      const result = await service.submit(text('solo'), { waitMs: 5000 })

      expect(result.outcome).toMatchObject({ ok: true })
      expect(reads.reduce((calls, read) => calls + read.mock.calls.length, 0)).toBe(0)
    })

    it('reads one field of the other jobs and not their data when there is a backlog', async () => {
      const service = await boot()
      const client = open.find(item => item.service === service)?.redis.client
      if (!client) throw new Error('no connection')
      ready = false
      for (const body of ['x', 'y', 'z']) await service.submit(text(body))
      ready = true
      const pipeline = jest.spyOn(client, 'pipeline')
      const hgetall = jest.spyOn(client, 'hgetall')
      const getJobs = jest.spyOn(Queue.prototype, 'getJobs')
      try {
        await until(() => sentBodies().length === 3)

        // One pipeline of single-field reads per turn, never the jobs themselves
        expect(pipeline).toHaveBeenCalled()
        expect(hgetall).not.toHaveBeenCalled()
        expect(getJobs).not.toHaveBeenCalled()
      } finally {
        getJobs.mockRestore()
      }
    })
  })

  describe('order across a restart', () => {
    it('keeps the order of the chat when the job that waited was put aside by the shutdown', async () => {
      const first = await boot()
      ready = false
      for (const body of ['a', 'b', 'c']) await first.submit(text(body))
      // 'a' is now waiting for the session inside the worker; the shutdown puts it aside
      await new Promise(resolve => setTimeout(resolve, 250))
      await shutdown(first)
      // A restart takes longer than the delay the waiting job was put aside for, so it is already
      // due when the new worker starts and is promoted behind the jobs that kept waiting
      await new Promise(resolve => setTimeout(resolve, 400))

      ready = true
      await boot()
      await until(() => sentBodies().length === 3)
      expect(sentBodies()).toEqual(['a', 'b', 'c'])
    })
  })

  describe('making way for an older job', () => {
    it('sends the job anyway when it cannot be put aside, out of order but not lost', async () => {
      const first = await boot()
      ready = false
      await first.submit(text('viejo'))
      await new Promise(resolve => setTimeout(resolve, 250))
      await shutdown(first)

      ready = true
      const moved = jest
        .spyOn(Job.prototype, 'moveToDelayed')
        .mockRejectedValue(new Error('redis blip'))
      try {
        const second = await boot()
        await second.submit(text('nuevo'))
        await until(() => sentBodies().length === 2)
      } finally {
        moved.mockRestore()
      }

      expect([...sentBodies()].sort()).toEqual(['nuevo', 'viejo'])
      expect(published.some(item => item.event === 'message_failed')).toBe(false)
    })
  })

  describe('a session that is deleted', () => {
    it('answers the caller that was still waiting instead of leaving it until its timeout', async () => {
      const service = await boot()
      ready = false
      const waiting = service.submit(text('espero'), { waitMs: 30_000 })
      await new Promise(resolve => setTimeout(resolve, 200))
      await removed?.(sessionId)

      const result = await waiting
      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    })

    it('is not given a new queue by a send that was already on its way', async () => {
      const service = await boot()
      await removed?.(sessionId)
      exists = false

      await expect(service.submit(text('tarde'))).rejects.toBeInstanceOf(NotFoundError)
      const queues: number[] = []
      service.watchQueues(list => queues.push(list.length))()
      expect(queues).toEqual([0])
    })

    it('drops the send policy state of the session, after its lane is closed', async () => {
      await boot()
      const order: string[] = []
      policy.forget.mockImplementation(() => {
        order.push('forget')
        return Promise.resolve()
      })

      await removed?.(sessionId)
      order.push('removed')

      expect(policy.forget).toHaveBeenCalledWith(sessionId)
      expect(order).toEqual(['forget', 'removed'])
    })

    it('drops the send policy state also when the session never had a lane', async () => {
      await boot()

      await removed?.('no-such-lane')

      expect(policy.forget).toHaveBeenCalledWith('no-such-lane')
    })

    it('fails the deletion call, not the lane cleanup, when the state cannot be dropped', async () => {
      await boot()
      policy.forget.mockRejectedValueOnce(new Error('redis down'))

      await expect(removed?.(sessionId)).rejects.toThrow('redis down')
    })

    // Success would say the sends are gone while they wait in Redis for a session of the same id
    it('fails the deletion call and still drops the state when the queue cannot be discarded', async () => {
      await boot()
      const obliterate = jest
        .spyOn(Queue.prototype, 'obliterate')
        .mockRejectedValueOnce(new Error('OOM command not allowed'))
      try {
        await expect(removed?.(sessionId)).rejects.toThrow('OOM command not allowed')
        expect(policy.forget).toHaveBeenCalledWith(sessionId)
      } finally {
        obliterate.mockRestore()
      }
    })

    it('does not fail the deletion when the lane never opened', async () => {
      const service = await boot()
      await removed?.('no-such-lane')
      await expect(service.status(sessionId, randomUUID())).rejects.toBeInstanceOf(NotFoundError)
    })
  })

  describe('what a deleted session leaves behind', () => {
    // The blocking connection of a worker lived on until the process stopped
    it('ends the connection the worker of the session duplicated', async () => {
      const release = jest.spyOn(RedisService.prototype, 'release')
      try {
        const service = await boot()
        await service.submit(text('before the delete'))
        await until(() => sentBodies().includes('before the delete'))

        await removed?.(sessionId)

        expect(release).toHaveBeenCalled()
        const [connection] = release.mock.calls[0] ?? []
        await until(() => connection?.status === 'end')
      } finally {
        release.mockRestore()
      }
    })

    // The idempotency keys of the old account must not answer the sends of the new one
    it('deletes the idempotency keys of the session', async () => {
      await boot()

      await removed?.(sessionId)

      expect(idempotency.deleteBySession).toHaveBeenCalledWith(sessionId)
    })

    // A lane that was opening when Redis froze: its wait has no end of its own
    it('does not hang on a lane that is still opening, and closes it when it opens', async () => {
      const release = jest.spyOn(RedisService.prototype, 'release')
      const service = await boot()
      let open: () => void = () => undefined
      // After the boot, which opens the lanes of the sessions there are
      const resume = jest.spyOn(Queue.prototype, 'resume').mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            open = resolve
          })
      )
      try {
        const late = `late-${sessionId}`
        const sent = service
          .submit({ ...text('never answered'), sessionId: late })
          .catch((error: unknown) => error)
        await until(() => resume.mock.calls.length > 0)

        await expect(removed?.(late)).rejects.toThrow(/timed out/)

        open()
        // The send gave up with its own bound and queued nothing
        await expect(sent).resolves.toMatchObject({ code: 'QUEUE_UNAVAILABLE' })
        await until(() => release.mock.calls.length > 0)
        await expect(removed?.(late)).resolves.toBeUndefined()
      } finally {
        open()
        resume.mockRestore()
        release.mockRestore()
      }
    }, 60_000)

    // A discard that Redis did not answer is still on its way: a second one, or a new session with
    // the id, has to wait for it, or it would take jobs added after it
    it('does not report an id as discarded while an earlier discard is still pending', async () => {
      await boot()
      let finish: () => void = () => undefined
      const obliterate = jest.spyOn(Queue.prototype, 'obliterate').mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finish = resolve
          })
      )
      try {
        await expect(removed?.('frozen-lane')).rejects.toThrow(/timed out/)
        await expect(removed?.('frozen-lane')).rejects.toThrow(/timed out/)
        expect(obliterate).toHaveBeenCalledTimes(1)

        finish()

        await expect(removed?.('frozen-lane')).resolves.toBeUndefined()
        expect(obliterate).toHaveBeenCalledTimes(2)
      } finally {
        finish()
        obliterate.mockRestore()
      }
    }, 60_000)
  })

  describe('the circuit breaker', () => {
    it('pauses the queue after SEND_BREAKER_THRESHOLD hard failures and resumes after the cooldown', async () => {
      const service = await boot()
      client.failNext('sendMessage', new WaOperationError('sendMessage', 'no'), 2)
      await service.submit(text('falla 1'))
      await service.submit(text('falla 2'))

      await until(() => published.some(item => item.data['code'] === 'SEND_BREAKER_OPEN'))
      await service.submit(text('detrás'))
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(sentBodies()).toEqual(['falla 1', 'falla 2'])

      await until(() => sentBodies().includes('detrás'))
    })

    it('resets the count on a send that works', async () => {
      const service = await boot()
      client.failNext('sendMessage', new WaOperationError('sendMessage', 'no'))
      await service.submit(text('falla'), { waitMs: 5000 })
      await service.submit(text('bien'), { waitMs: 5000 })
      client.failNext('sendMessage', new WaOperationError('sendMessage', 'no'))
      await service.submit(text('falla otra vez'), { waitMs: 5000 })

      expect(sentBodies()).toHaveLength(3)
      expect(published.some(item => item.data['code'] === 'SEND_BREAKER_OPEN')).toBe(false)
    })
  })

  describe('the health throttle', () => {
    it('feeds every outcome to the policy and publishes session_error when it trips', async () => {
      const service = await boot()
      policy.recordOutcome.mockResolvedValueOnce(true)
      await service.submit(text('uno'), { waitMs: 5000 })

      expect(policy.recordOutcome).toHaveBeenCalledWith(sessionId, 'ok')
      expect(published.find(item => item.event === 'session_error')?.data).toMatchObject({
        code: 'SEND_HEALTH_DEGRADED'
      })
    })

    it('does not lose the outcome when the bookkeeping fails', async () => {
      const service = await boot()
      policy.recordOutcome.mockRejectedValue(new Error('postgres down'))
      const result = await service.submit(text('uno'), { waitMs: 5000 })

      expect(result.outcome).toMatchObject({ ok: true })
    })
  })

  describe('reads', () => {
    it('refuses a send for a session that does not exist', async () => {
      const service = await boot()
      exists = false

      await expect(service.submit(text('x'))).rejects.toBeInstanceOf(NotFoundError)
    })

    it('answers 404 for a job that does not exist', async () => {
      const service = await boot()

      await expect(service.status(sessionId, randomUUID())).rejects.toBeInstanceOf(NotFoundError)
    })

    it('reports a queued job and tells when a call to WhatsApp is in flight', async () => {
      const service = await boot()
      let release: (() => void) | undefined
      client.script(
        'sendMessage',
        () => new Promise(resolve => (release = () => resolve(buildMessageDto())))
      )
      const { jobId } = await service.submit(text('lento'))

      await until(() => service.isSending(sessionId))
      await expect(service.status(sessionId, jobId)).resolves.toMatchObject({ status: 'active' })
      release?.()
      await until(() => !service.isSending(sessionId))
    })
  })

  // Redis keeps the whole job, base64 media included, so the number of jobs alone does not bound it
  describe('why a lane that does not open refuses a send', () => {
    it.each([
      ['out_of_memory', "OOM command not allowed when used memory > 'maxmemory'. script: abc"],
      ['other', 'something that is not Redis being slow']
    ])('is counted as %s', async (reason, message) => {
      const service = await boot()
      // A session whose queue is not open yet: those of the rows are opened at boot
      const fresh = `${sessionId}-${reason}`
      // As ioredis names what Redis refuses
      const failure = Object.assign(new Error(message), {
        name: reason === 'out_of_memory' ? 'ReplyError' : 'Error'
      })
      const resume = jest.spyOn(Queue.prototype, 'resume').mockRejectedValueOnce(failure)
      try {
        await expect(service.submit(text('a', { sessionId: fresh }))).rejects.toMatchObject({
          code: 'QUEUE_UNAVAILABLE'
        })

        expect(await refusals()).toEqual({ [reason]: 1 })
      } finally {
        resume.mockRestore()
      }
    })
  })

  describe('the byte budget', () => {
    const SIZE = 900_000
    // Two media jobs of this size fit in the budget of a session, a third does not
    const BUDGET = {
      MAX_MEDIA_BYTES: '3000',
      SEND_QUEUE_MAX_BYTES_PER_SESSION: '2000000',
      SEND_QUEUE_MAX_BYTES_TOTAL: '3000000'
    }
    const image = (extra: Partial<NewSendJob> = {}): NewSendJob => ({
      sessionId,
      chatId: CHAT,
      content: { type: 'media', media: { mimetype: 'image/png', data: 'A'.repeat(SIZE) } },
      ...extra
    })
    const storedBytes = (id: string, jobId: string): Promise<number> =>
      withQueue(id, async queue => {
        const job = (await queue.getJob(jobId)) as Job<SendJobData> | undefined
        return JSON.stringify(job?.data ?? null).length
      })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('refuses the send that would take the queue of the session over its bytes', async () => {
      const service = await boot(BUDGET)
      ready = false
      await service.submit(image())
      await service.submit(image())

      const refused = await service.submit(image()).catch((error: unknown) => error)

      expect(refused).toMatchObject({
        code: 'SEND_QUEUE_FULL',
        status: 429,
        nothingQueued: true,
        details: { scope: 'session', measure: 'bytes', limit: 2_000_000 }
      })
      expect(await refusals()).toEqual({ session_bytes: 1 })
      // A text still fits in what is left
      await expect(service.submit(text('small'))).resolves.toMatchObject({})
    })

    it('lets only what fits through when many sends arrive at once', async () => {
      const service = await boot(BUDGET)
      ready = false

      const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => service.submit(image())))

      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2)
    })

    it('counts the bytes of every session against SEND_QUEUE_MAX_BYTES_TOTAL', async () => {
      const other = `${sessionId}-other`
      const service = await boot(BUDGET)
      ready = false
      try {
        await service.submit(image())
        await service.submit(image())
        await service.submit(image({ sessionId: other }))

        await expect(service.submit(image({ sessionId: other }))).rejects.toMatchObject({
          code: 'SEND_QUEUE_FULL',
          details: { scope: 'global', measure: 'bytes', limit: 3_000_000 }
        })
        expect(await refusals()).toEqual({ global_bytes: 1 })

        // Jobs that leave Redis by another road (expired, removed by hand) free their room at once
        await withQueue(sessionId, queue => queue.drain(true))
        await expect(service.submit(image({ sessionId: other }))).resolves.toMatchObject({})
      } finally {
        await shutdown(service)
        await withQueue(other, queue => queue.obliterate({ force: true }))
      }
    })

    describe('between sessions', () => {
      const other = `${sessionId}-other`

      afterEach(async () => {
        for (const { service } of [...open]) await shutdown(service)
        await withQueue(other, queue => queue.obliterate({ force: true }))
      })

      it('does not let a send that is going to be refused take room from one that fits', async () => {
        const service = await boot({ ...BUDGET, SEND_QUEUE_MAX_BYTES_TOTAL: '2500000' })
        ready = false
        await service.submit(image())
        await service.submit(image())
        await service.submit({ ...text('open the lane'), sessionId: other })

        // The send that does not fit stays undecided while the other one asks
        let release = (): void => undefined
        const gate = new Promise<void>(resolve => {
          release = resolve
        })
        // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the queue below
        const real = Queue.prototype.getRanges
        let held = false
        jest.spyOn(Queue.prototype, 'getRanges').mockImplementation(async function (
          this: Queue,
          ...args: Parameters<typeof real>
        ) {
          const mine = !held && this.name === sendQueueName(sessionId)
          if (mine) held = true
          const ids = await real.apply(this, args)
          if (mine) await gate
          return ids
        })
        const undecided = Promise.allSettled([service.submit(image())])
        await until(() => held)

        const [fits] = await Promise.allSettled([
          service.submit({ ...text('fits'), sessionId: other })
        ])
        release()
        const [refused] = await undecided

        expect(refused.status).toBe('rejected')
        expect(fits.status).toBe('fulfilled')
      })

      it('forgets the room of a deleted session, an add still in flight included', async () => {
        const service = await boot({
          ...BUDGET,
          SEND_QUEUE_MAX_BYTES_TOTAL: '2000000',
          SEND_ENQUEUE_TIMEOUT_MS: '300'
        })
        ready = false
        await service.submit({ ...text('open the lane'), sessionId: other })
        const add = jest
          .spyOn(Queue.prototype, 'add')
          .mockImplementationOnce(() => new Promise(() => undefined))
        const inFlight = service
          .submit(image({ sessionId: other }))
          .catch((error: unknown) => error)
        await until(() => add.mock.calls.length === 1)

        await removed?.(other)
        await inFlight

        await service.submit(image())
        await expect(service.submit(image())).resolves.toMatchObject({})
      })

      it('keeps a job counted when an older reading of the queue ends after it landed', async () => {
        const service = await boot({ ...BUDGET, SEND_QUEUE_MAX_BYTES_TOTAL: '2000000' })
        ready = false
        await service.submit(image())
        await service.submit({ ...text('open the lane'), sessionId: other })
        await new Promise(resolve => setTimeout(resolve, 100))
        let release = (): void => undefined
        const gate = new Promise<void>(resolve => {
          release = resolve
        })
        // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the queue below
        const real = Queue.prototype.getRanges
        let call = 0
        jest.spyOn(Queue.prototype, 'getRanges').mockImplementation(async function (
          this: Queue,
          ...args: Parameters<typeof real>
        ) {
          call += 1
          const mine = call
          // The third reading is the one after the second add: it never ends, so it corrects nothing
          if (mine === 3) return new Promise<string[]>(() => undefined)
          const ids = await real.apply(this, args)
          if (mine === 1) await gate
          return ids
        })
        const stale = service.ensureRoom(sessionId)
        await until(() => call === 1)

        await service.submit(image())
        release()
        await stale

        await expect(service.submit(image({ sessionId: other }))).rejects.toMatchObject({
          details: { scope: 'global', measure: 'bytes' }
        })
      })
    })

    it('drops the media of a job that ended while Postgres is not answering', async () => {
      idempotency.complete.mockImplementationOnce(() => new Promise(() => undefined))
      const service = await boot(BUDGET)

      const { jobId } = await service.submit(image({ idempotencyKey: 'slow-database' }))

      await until(async () => (await storedBytes(sessionId, jobId)) < 1000)
    })

    it('drops the media of the last job before a shutdown closes the queue', async () => {
      const service = await boot(BUDGET)
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the job below
      const real = Job.prototype.getState
      jest.spyOn(Job.prototype, 'getState').mockImplementationOnce(async function (this: Job) {
        await new Promise(resolve => setTimeout(resolve, 200))
        return real.call(this)
      })
      const { jobId } = await service.submit(image(), { waitMs: 5000 })

      await shutdown(service)

      expect(await storedBytes(sessionId, jobId)).toBeLessThan(1000)
    })

    it('counts the jobs a previous process left in Redis', async () => {
      const first = await boot(BUDGET)
      ready = false
      await first.submit(image())
      await first.submit(image())
      await shutdown(first)

      const second = await boot(BUDGET)

      await expect(second.submit(image())).rejects.toMatchObject({
        details: { scope: 'session', measure: 'bytes' }
      })
    })

    it('drops the media of a job that ended from Redis and keeps its answer', async () => {
      const service = await boot(BUDGET)

      const { jobId, outcome } = await service.submit(image(), { waitMs: 5000 })

      expect(outcome).toMatchObject({ ok: true })
      await until(async () => (await storedBytes(sessionId, jobId)) < 1000)
      await expect(service.status(sessionId, jobId)).resolves.toMatchObject({ status: 'sent' })
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })

    it('never sends a job again without its media when someone retries it by hand', async () => {
      const service = await boot(BUDGET)
      client.failNext('sendMessage', new WaOperationError('sendMessage', 'no'))
      const { jobId } = await service.submit(image(), { waitMs: 5000 })
      await until(async () => (await storedBytes(sessionId, jobId)) < 1000)
      // As if it had failed before the dispatch, the one case that carries no mark
      await withQueue(sessionId, async queue => {
        const job = (await queue.getJob(jobId)) as Job<SendJobData> | undefined
        if (!job) throw new Error('no job')
        const rest = { ...job.data }
        delete rest.dispatchedAt
        await job.updateData(rest)
        published = []
        await job.retry('completed')
      })

      await until(() => published.some(entry => entry.event === 'message_failed'))
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })

    it('answers 503 with nothing queued when Redis has no memory left for the add', async () => {
      const service = await boot()
      const refusal = Object.assign(
        new Error("OOM command not allowed when used memory > 'maxmemory'. script: abc"),
        { name: 'ReplyError' }
      )
      jest.spyOn(Queue.prototype, 'add').mockRejectedValueOnce(refusal)

      await expect(service.submit(text('x'))).rejects.toMatchObject({
        code: 'QUEUE_UNAVAILABLE',
        status: 503,
        nothingQueued: true,
        details: { queued: false }
      })
    })

    it('tells a caller there is no room without queueing anything', async () => {
      const service = await boot({ SEND_QUEUE_MAX_PER_SESSION: '1' })
      ready = false
      await expect(service.ensureRoom(sessionId)).resolves.toBeUndefined()
      await service.submit(text('a'))

      await expect(service.ensureRoom(sessionId)).rejects.toMatchObject({
        code: 'SEND_QUEUE_FULL',
        details: { scope: 'session', measure: 'jobs', limit: 1 }
      })
    })
  })

  describe('admission', () => {
    const depthOf = async (id: string): Promise<number> => {
      const redis = new RedisService(config())
      const queue = new Queue(sendQueueName(id), { connection: redis.client })
      const counts = await queue.getJobCounts('waiting', 'delayed', 'active')
      await queue.close()
      await redis.onApplicationShutdown()
      return Object.values(counts).reduce((sum, n) => sum + n, 0)
    }

    it('refuses the send that passes SEND_QUEUE_MAX_PER_SESSION, queues nothing and says when to retry', async () => {
      const service = await boot({ SEND_QUEUE_MAX_PER_SESSION: '3', SEND_MIN_INTERVAL_MS: '3000' })
      ready = false
      for (const body of ['a', 'b', 'c']) await service.submit(text(body))

      const refused = await service.submit(text('d')).catch((error: unknown) => error)

      expect(refused).toBeInstanceOf(ServiceBusyError)
      expect(refused).toMatchObject({
        code: 'SEND_QUEUE_FULL',
        status: 429,
        retryAfterSeconds: 3,
        nothingQueued: true,
        details: { scope: 'session', limit: 3 }
      })
      expect(await depthOf(sessionId)).toBe(3)
    })

    it('lets only the cap through when many sends arrive at once', async () => {
      const service = await boot({ SEND_QUEUE_MAX_PER_SESSION: '3' })
      ready = false

      const results = await Promise.allSettled(
        Array.from({ length: 12 }, (_, n) => service.submit(text(`m${n}`)))
      )

      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(3)
      expect(await depthOf(sessionId)).toBe(3)
    })

    it('takes sends again once the queue drains', async () => {
      const service = await boot({ SEND_QUEUE_MAX_PER_SESSION: '2' })
      ready = false
      await service.submit(text('a'))
      await service.submit(text('b'))
      await expect(service.submit(text('c'))).rejects.toMatchObject({ code: 'SEND_QUEUE_FULL' })

      ready = true
      await until(() => sentBodies().length === 2)
      await until(async () => (await depthOf(sessionId)) === 0)

      await expect(service.submit(text('d'))).resolves.toMatchObject({})
    })

    it('counts the sends of every session against SEND_QUEUE_MAX_TOTAL', async () => {
      const other = `${sessionId}-b`
      const service = await boot({ SEND_QUEUE_MAX_PER_SESSION: '3', SEND_QUEUE_MAX_TOTAL: '3' })
      ready = false
      try {
        await service.submit(text('a'))
        await service.submit(text('b'))
        await service.submit({ ...text('c'), sessionId: other })

        await expect(service.submit({ ...text('d'), sessionId: other })).rejects.toMatchObject({
          code: 'SEND_QUEUE_FULL',
          details: { scope: 'global', limit: 3 }
        })
        await expect(service.submit(text('e'))).rejects.toMatchObject({
          code: 'SEND_QUEUE_FULL',
          details: { scope: 'global' }
        })
      } finally {
        await shutdown(service)
        const redis = new RedisService(config())
        const queue = new Queue(sendQueueName(other), { connection: redis.client })
        await queue.obliterate({ force: true })
        await queue.close()
        await redis.onApplicationShutdown()
      }
    })

    it('answers 503 at once and queues nothing while Redis is not connected', async () => {
      const service = await boot()
      const entry = open.find(item => item.service === service)
      const client = entry?.redis.client as RedisService['client']
      const original = Object.getOwnPropertyDescriptor(client, 'status')
      Object.defineProperty(client, 'status', { configurable: true, get: () => 'reconnecting' })

      const started = Date.now()
      const refused = await service.submit(text('x')).catch((error: unknown) => error)
      if (original) Object.defineProperty(client, 'status', original)

      expect(Date.now() - started).toBeLessThan(500)
      expect(refused).toMatchObject({
        code: 'QUEUE_UNAVAILABLE',
        status: 503,
        nothingQueued: true,
        details: { queued: false }
      })
      expect(await depthOf(sessionId)).toBe(0)
    })

    it('answers 503 at once to a job lookup while Redis is not connected, without saying nothing was queued', async () => {
      const service = await boot()
      const entry = open.find(item => item.service === service)
      const client = entry?.redis.client as RedisService['client']
      const original = Object.getOwnPropertyDescriptor(client, 'status')
      Object.defineProperty(client, 'status', { configurable: true, get: () => 'reconnecting' })

      try {
        const refused = await service.status(sessionId, 'abc').catch((error: unknown) => error)

        expect(refused).toMatchObject({
          code: 'QUEUE_UNAVAILABLE',
          status: 503,
          nothingQueued: false,
          details: { queued: 'unknown' }
        })
      } finally {
        if (original) Object.defineProperty(client, 'status', original)
      }
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('answers 503 with queued unknown when Redis does not confirm the add in time, and admits the next send', async () => {
      const service = await boot({ SEND_ENQUEUE_TIMEOUT_MS: '100' })
      jest.spyOn(Queue.prototype, 'add').mockImplementationOnce(() => new Promise(() => undefined))

      const refused = await service
        .submit(text('x'), { jobId: 'idem-test' })
        .catch((error: unknown) => error)

      expect(refused).toMatchObject({
        code: 'QUEUE_UNAVAILABLE',
        nothingQueued: false,
        details: { queued: 'unknown' },
        message: expect.stringContaining('same Idempotency-Key') as string
      })
      // The reservation of the failed add was given back: the queue is not slowly refusing sends
      await expect(service.submit(text('y'))).resolves.toMatchObject({})
    })

    it('withdraws the job of a send without a key when its late add finally lands', async () => {
      const service = await boot({ SEND_ENQUEUE_TIMEOUT_MS: '100' })
      ready = false
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the queue as `this` below
      const realAdd = Queue.prototype.add
      jest.spyOn(Queue.prototype, 'add').mockImplementationOnce(function (
        this: Queue,
        ...args: Parameters<Queue['add']>
      ) {
        return new Promise(resolve => setTimeout(resolve, 300)).then(() =>
          realAdd.apply(this, args)
        )
      } as Queue['add'])

      const refused = await service.submit(text('x')).catch((error: unknown) => error)

      expect(refused).toMatchObject({ details: { queued: 'unknown' } })
      await until(async () => (await depthOf(sessionId)) === 0, 3000)
    })

    // An idle worker takes the late job before the withdrawal lands, and a retry without a key sends again
    it('never sends the late job of a send without a key, even when the worker takes it first', async () => {
      const service = await boot({ SEND_ENQUEUE_TIMEOUT_MS: '100' })
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the queue as `this` below
      const realAdd = Queue.prototype.add
      jest.spyOn(Queue.prototype, 'add').mockImplementationOnce(function (
        this: Queue,
        ...args: Parameters<Queue['add']>
      ) {
        return new Promise(resolve => setTimeout(resolve, 300)).then(() =>
          realAdd.apply(this, args)
        )
      } as Queue['add'])
      // The removal finds the job locked by the worker that already holds it
      jest.spyOn(Queue.prototype, 'remove').mockResolvedValue(0)

      const refused = await service.submit(text('x')).catch((error: unknown) => error)
      expect(refused).toMatchObject({ details: { queued: 'unknown' } })

      await until(() => published.some(item => item.event === 'message_failed'), 3000)
      expect(sentBodies()).toEqual([])
      // Nothing was tried against WhatsApp: it says nothing about the health of the session
      expect(policy.recordOutcome).not.toHaveBeenCalled()
      expect(published.find(item => item.event === 'message_failed')?.data).toMatchObject({
        error: { code: 'QUEUE_UNAVAILABLE' }
      })
    })

    it('still does not send an abandoned job that runs again because its end could not be recorded', async () => {
      const service = await boot({ SEND_ENQUEUE_TIMEOUT_MS: '100' })
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the queue as `this` below
      const realAdd = Queue.prototype.add
      jest.spyOn(Queue.prototype, 'add').mockImplementationOnce(function (
        this: Queue,
        ...args: Parameters<Queue['add']>
      ) {
        return new Promise(resolve => setTimeout(resolve, 300)).then(() =>
          realAdd.apply(this, args)
        )
      } as Queue['add'])
      jest.spyOn(Queue.prototype, 'remove').mockResolvedValue(0)
      // The lock is gone by the time the job ends: neither end can be written
      const completing = jest
        .spyOn(Job.prototype, 'moveToCompleted')
        .mockRejectedValueOnce(new Error('Missing lock'))
      const failing = jest
        .spyOn(Job.prototype, 'moveToFailed')
        .mockRejectedValueOnce(new Error('Missing lock'))
      try {
        await service.submit(text('x')).catch(() => undefined)
        await until(() => failing.mock.calls.length === 1, 3000)
        const [stuck] = await withQueue(sessionId, queue => queue.getJobs(['active']))

        await expireLock(sessionId, stuck?.id ?? '')

        await until(() => published.some(item => item.event === 'message_failed'), 3000)
        expect(sentBodies()).toEqual([])
      } finally {
        completing.mockRestore()
        failing.mockRestore()
      }
    })

    it('does not dispatch a job the worker took while the confirmation of its add was still on the way', async () => {
      const service = await boot({ SEND_ENQUEUE_TIMEOUT_MS: '100' })
      ready = false
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the queue as `this` below
      const realAdd = Queue.prototype.add
      // The job is in Redis at once; only the answer to the add is late
      jest.spyOn(Queue.prototype, 'add').mockImplementationOnce(function (
        this: Queue,
        ...args: Parameters<Queue['add']>
      ) {
        const added = realAdd.apply(this, args)
        return new Promise(resolve => setTimeout(resolve, 300)).then(() => added)
      } as Queue['add'])

      await expect(service.submit(text('x'))).rejects.toMatchObject({
        details: { queued: 'unknown' }
      })
      ready = true

      await until(() => published.some(item => item.event === 'message_failed'), 3000)
      expect(sentBodies()).toEqual([])
    })

    it('answers a send that is already queued even when the depth count after the add never returns', async () => {
      const service = await boot()
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the queue as `this` below
      const realCounts = Queue.prototype.getJobCounts
      // The first call is the room check before the add; the one after the add hangs
      jest
        .spyOn(Queue.prototype, 'getJobCounts')
        .mockImplementationOnce(function (this: Queue, ...args: Parameters<Queue['getJobCounts']>) {
          return realCounts.apply(this, args)
        })
        .mockImplementation(() => new Promise(() => undefined))

      const answered = await Promise.race([
        service.submit(text('x'), { waitMs: 3000 }),
        new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 1500))
      ])

      expect(answered).not.toBe('hung')
      expect(answered).toMatchObject({ outcome: { ok: true } })
      expect(sentBodies()).toEqual(['x'])
    })

    it('answers 503 not queued, and gives the place back, when Redis fails while the room is counted', async () => {
      const service = await boot({ SEND_QUEUE_MAX_PER_SESSION: '1' })
      jest
        .spyOn(Queue.prototype, 'getRanges')
        .mockRejectedValueOnce(new Error('Connection is closed.'))

      await expect(service.submit(text('x'))).rejects.toMatchObject({
        code: 'QUEUE_UNAVAILABLE',
        nothingQueued: true
      })
      await expect(service.submit(text('y'))).resolves.toMatchObject({})
    })
  })

  // Jobs the worker of the service never takes: the boot has not loaded the sessions
  const bootIdle = (env: Record<string, string> = {}): Promise<SendQueueService> => {
    whenLoaded = () => new Promise<void>(() => undefined)
    return boot(env)
  }

  // Takes the jobs of the session with a worker of its own, as another process would
  const takeWith = (
    jobId: string,
    handler: () => Promise<unknown>,
    ended: 'completed' | 'failed'
  ): Promise<void> =>
    withQueue(sessionId, async queue => {
      const redis = new RedisService(config())
      const worker = new Worker(sendQueueName(sessionId), handler, { connection: redis.client })
      try {
        await until(async () => (await queue.getJobState(jobId)) === ended)
      } finally {
        await worker.close()
        await redis.onApplicationShutdown()
      }
    })

  describe('what the status of a job says when the queue itself ended it', () => {
    it.each([
      ['may have been sent', { dispatchedAt: 1 }, 'UNKNOWN_OUTCOME'],
      ['never reached WhatsApp', {}, 'INTERNAL']
    ])('says that a failed job %s', async (_name, mark, code) => {
      const service = await bootIdle()
      const { jobId } = await service.submit(text('roto'))
      await withQueue(sessionId, async queue => {
        const job = await queue.getJob(jobId)
        await job?.updateData({ ...(job.data as SendJobData), ...mark })
      })
      await takeWith(jobId, () => Promise.reject(new Error('boom')), 'failed')

      await expect(service.status(sessionId, jobId)).resolves.toMatchObject({
        status: 'failed',
        error: { code }
      })
    })

    it('answers 404 for a job that completed without keeping an outcome', async () => {
      const service = await bootIdle()
      const { jobId } = await service.submit(text('mudo'))
      await takeWith(jobId, () => Promise.resolve({}), 'completed')

      await expect(service.status(sessionId, jobId)).rejects.toBeInstanceOf(NotFoundError)
    })

    it('answers 503 for a read Redis does not answer, and passes on any other failure', async () => {
      const service = await boot({ SEND_ENQUEUE_TIMEOUT_MS: '200' })
      const read = jest.spyOn(Queue.prototype, 'getJobState')
      try {
        read.mockImplementationOnce(() => new Promise(() => undefined))
        await expect(service.status(sessionId, randomUUID())).rejects.toMatchObject({
          code: 'QUEUE_UNAVAILABLE'
        })
        read.mockRejectedValueOnce(new Error('WRONGTYPE'))
        await expect(service.status(sessionId, randomUUID())).rejects.toThrow('WRONGTYPE')
      } finally {
        read.mockRestore()
      }
    })
  })

  describe('an add Redis does not answer well', () => {
    it('passes on a failure of the add that is neither a timeout nor lack of memory', async () => {
      const service = await boot()
      const add = jest.spyOn(Queue.prototype, 'add').mockRejectedValueOnce(new Error('WRONGTYPE'))
      try {
        await expect(service.submit(text('x'))).rejects.toThrow('WRONGTYPE')
      } finally {
        add.mockRestore()
      }
    })

    it('withdraws the job of a send without a key when its add lands late', async () => {
      const service = await bootIdle({ SEND_ENQUEUE_TIMEOUT_MS: '200' })
      const original = Reflect.get(Queue.prototype, 'add') as Queue['add'] // reason: called on its queue below
      let land: () => void = () => undefined
      const add = jest.spyOn(Queue.prototype, 'add').mockImplementationOnce(function (
        this: Queue,
        ...args: Parameters<Queue['add']>
      ) {
        return new Promise<void>(resolve => (land = resolve)).then(() => original.apply(this, args))
      })
      try {
        await expect(service.submit(text('tarde'))).rejects.toMatchObject({
          code: 'QUEUE_UNAVAILABLE',
          nothingQueued: false
        })
        const removed = jest.spyOn(Queue.prototype, 'remove')
        land()
        await until(() => removed.mock.results.length > 0)
        await expect(removed.mock.results[0]?.value).resolves.toBe(1)
        await expect(withQueue(sessionId, queue => queue.getJobCounts('waiting'))).resolves.toEqual(
          {
            waiting: 0
          }
        )
        removed.mockRestore()
      } finally {
        add.mockRestore()
      }
    })
  })

  describe('the reading of what a queue holds', () => {
    const answering = (results: [Error | null, unknown][] | null) => {
      const client = open[0]?.redis.client
      if (client === undefined) throw new Error('no service')
      const fake = { hstrlen: () => fake, exec: () => Promise.resolve(results) }
      return jest.spyOn(client, 'pipeline').mockReturnValue(
        fake as unknown as ReturnType<typeof client.pipeline> // reason: only the two calls made
      )
    }

    it('refuses a send when the size of a job cannot be read', async () => {
      const service = await bootIdle()
      await service.submit(text('uno'))
      const reading = answering([[new Error('WRONGTYPE'), null]])
      try {
        await expect(service.ensureRoom(sessionId)).rejects.toMatchObject({
          code: 'QUEUE_UNAVAILABLE'
        })
      } finally {
        reading.mockRestore()
      }
    })

    it('counts no bytes when Redis answers nothing at all', async () => {
      const service = await bootIdle()
      await service.submit(text('uno'))
      const reading = answering(null)
      try {
        await expect(service.ensureRoom(sessionId)).resolves.toBeUndefined()
      } finally {
        reading.mockRestore()
      }
    })

    it('takes a count Redis leaves out as none for the depth gauge', async () => {
      const counts = jest.spyOn(Queue.prototype, 'getJobCounts').mockResolvedValue({})
      try {
        const service = await boot()
        await service.submit(text('x'), { waitMs: 3000 })
        await until(() => counts.mock.calls.length > 1)
        expect(sentBodies()).toEqual(['x'])
        await expect(depthOf(service)).resolves.toBe(0)
      } finally {
        counts.mockRestore()
      }
    })
  })

  describe('what the memory guard and the dashboard ask', () => {
    it('says a session without a queue is not sending, through the check the guard was given', async () => {
      busyChecks.length = 0
      const service = await boot()

      expect(service.isSending('nobody')).toBe(false)
      expect(busyChecks.at(-1)?.(sessionId)).toBe(false)
    })

    it('tells a watcher of the queues until it stops watching', async () => {
      const service = await boot()
      const seen: number[] = []
      const stop = service.watchQueues(queues => seen.push(queues.length))
      stop()
      await removed?.(sessionId)

      expect(seen).toEqual([1])
    })
  })

  describe('closing', () => {
    it('refuses a send once it has drained, and queues nothing', async () => {
      const service = await boot()
      await service.drain()

      await expect(service.submit(text('tarde'))).rejects.toThrow()
      await expect(service.status(sessionId, randomUUID())).rejects.toThrow('shutting down')
      await expect(withQueue(sessionId, queue => queue.getJobCounts('waiting'))).resolves.toEqual({
        waiting: 0
      })
    })

    it('closes although a lane that was opening fails', async () => {
      const service = await boot()
      const other = `${sessionId}-b`
      let fail: () => void = () => undefined
      const resume = jest
        .spyOn(Queue.prototype, 'resume')
        .mockImplementationOnce(
          () => new Promise<void>((_resolve, reject) => (fail = () => reject(new Error('down'))))
        )
      try {
        const opening = expect(service.status(other, randomUUID())).rejects.toThrow('down')
        await until(() => resume.mock.calls.length === 1)
        const drained = service.drain()
        fail()

        await expect(drained).resolves.toBeUndefined()
        await opening
      } finally {
        resume.mockRestore()
      }
    })

    it('starts no worker when it closes while the sessions are still loading', async () => {
      let finish: () => void = () => undefined
      whenLoaded = () => new Promise<void>(resolve => (finish = resolve))
      const run = jest.spyOn(Worker.prototype, 'run')
      try {
        const service = await boot()
        await shutdown(service)
        finish()
        await new Promise(resolve => setImmediate(resolve))

        expect(run).not.toHaveBeenCalled()
      } finally {
        run.mockRestore()
      }
    })

    it('stops asking for the sessions when it closes while it waits to ask again', async () => {
      const asked = jest.fn(() => Promise.reject(new Error('no database')))
      whenLoaded = asked
      const service = await boot({ SEND_NOT_READY_RETRY_MS: '60000' })
      await until(() => asked.mock.calls.length === 1)
      await shutdown(service)
      await new Promise(resolve => setImmediate(resolve))

      expect(asked).toHaveBeenCalledTimes(1)
    })

    it('leaves no timer behind when it closes with the breaker open', async () => {
      const cooldown = 600_000
      const service = await boot({ SEND_BREAKER_COOLDOWN_MS: String(cooldown) })
      const timers = jest.spyOn(global, 'setTimeout')
      const cleared = jest.spyOn(global, 'clearTimeout')
      try {
        client.failNext('sendMessage', new WaOperationError('sendMessage', 'no'), 2)
        await service.submit(text('falla 1'))
        await service.submit(text('falla 2'))
        await until(() => published.some(item => item.data['code'] === 'SEND_BREAKER_OPEN'))
        const index = timers.mock.calls.findIndex(([, delay]) => delay === cooldown)
        const breaker: unknown = timers.mock.results[index]?.value
        expect(breaker).toBeDefined()

        await shutdown(service)

        expect(cleared).toHaveBeenCalledWith(breaker)
      } finally {
        timers.mockRestore()
        cleared.mockRestore()
      }
    })

    it('answers only the callers of the session that is deleted', async () => {
      const service = await bootIdle()
      const other = `${sessionId}-b`
      const waiting = service.submit(text('otra', { sessionId: other }), { waitMs: 300 })
      await new Promise(resolve => setTimeout(resolve, 100))
      await removed?.(sessionId)

      await expect(waiting).resolves.not.toHaveProperty('outcome.ok', false)
      await removed?.(other)
    })
  })

  describe('a job that fails around its dispatch', () => {
    const spendsTheBudget = (): void => {
      policy.admit.mockImplementationOnce((...args: unknown[]) => {
        const intent = args[0] as SendIntent // reason: the only argument of `admit`
        intent.onSpent?.(Date.now())
        return Promise.resolve(ALLOW)
      })
    }

    it('says the outcome is unknown when the job breaks after its dispatch mark', async () => {
      const run = jest
        .spyOn(SendJobProcessor.prototype, 'run')
        .mockImplementationOnce(async (_data, hooks) => {
          await hooks.markDispatched()
          // What a library can reject with: not every failure is an Error
          return jest.fn<Promise<never>, []>().mockRejectedValue('not an error')()
        })
      try {
        const service = await boot()

        await expect(service.submit(text('a medias'), { waitMs: 3000 })).resolves.toMatchObject({
          outcome: { ok: false, error: { code: 'UNKNOWN_OUTCOME' } }
        })
      } finally {
        run.mockRestore()
      }
    })

    // BullMQ keeps in memory the data it failed to write: a later write must not carry the mark of a
    // send that never started
    it('does not carry a dispatch mark Redis refused to write', async () => {
      const full = Object.assign(new Error('OOM command not allowed'), { name: 'ReplyError' })
      const real = Reflect.get(Job.prototype, 'updateData')
      const update = jest.spyOn(Job.prototype, 'updateData').mockImplementation(function (
        this: Job,
        data: unknown
      ) {
        const written = data as SendJobData // reason: the only data of these jobs
        if (written.dispatchedAt === undefined) return real.call(this, data)
        this.data = data
        return Promise.reject(full)
      })
      try {
        const service = await boot({ SEND_MAX_WAIT_MS: '1', SEND_NOT_READY_RETRY_MS: '5' })
        spendsTheBudget()

        const { jobId, outcome } = await service.submit(text('sin memoria'), { waitMs: 3000 })

        expect(outcome).toMatchObject({ ok: false, error: { code: 'QUEUE_UNAVAILABLE' } })
        expect(sentBodies()).toEqual([])
        // The trim of the ended job writes its data once more
        await until(async () => (await dataOf(jobId))?.budgetSpentAt === undefined)
        const stored = await dataOf(jobId)
        expect(stored).not.toHaveProperty('dispatchedAt')
      } finally {
        update.mockRestore()
      }
    })

    it('does not trim a job BullMQ did not record as ended', async () => {
      const state = jest.spyOn(Job.prototype, 'getState').mockResolvedValue('active')
      const update = jest.spyOn(Job.prototype, 'updateData')
      try {
        const service = await boot()
        spendsTheBudget()
        await service.submit(text('x'), { waitMs: 3000 })
        await until(() => state.mock.calls.length > 0)
        await new Promise(resolve => setImmediate(resolve))

        // What it paid and the dispatch mark; no write after the end
        expect(update).toHaveBeenCalledTimes(2)
      } finally {
        state.mockRestore()
        update.mockRestore()
      }
    })

    it('ends the key of a send that has no message with a null id', async () => {
      const service = await boot()
      await service.submit(
        {
          sessionId,
          chatId: CHAT,
          content: { type: 'forward', messageId: 'true_1@c.us_A' },
          idempotencyKey: 'k-forward'
        },
        { waitMs: 3000 }
      )
      await until(() => idempotency.complete.mock.calls.length > 0)

      expect(idempotency.complete.mock.calls[0]).toMatchObject([
        sessionId,
        'k-forward',
        { messageId: null }
      ])
    })
  })

  it.each([
    // What came with an error would hold the job back if it were read: an older job of no chat
    ['an error for a job', [[new Error('WRONGTYPE'), ['0', null]]]],
    ['nothing at all', null]
  ])('sends the jobs when the order check is answered with %s', async (_name, results) => {
    let load: () => void = () => undefined
    whenLoaded = () => new Promise<void>(resolve => (load = resolve))
    const service = await boot()
    await service.submit(text('uno'))
    await service.submit(text('dos'))
    const client = open[0]?.redis.client
    if (client === undefined) throw new Error('no service')
    const original = client.pipeline.bind(client)
    // Only the reads of the order check (`hmget`) are answered so; the rest goes to Redis
    const reading = jest.spyOn(client, 'pipeline').mockImplementation(() => {
      const real: ChainableCommander = original()
      const fake = {
        hstrlen: (key: string, field: string) => {
          real.hstrlen(key, field)
          return fake
        },
        hmget: () => {
          ordering = true
          return fake
        },
        exec: () => (ordering ? Promise.resolve(results) : real.exec())
      }
      let ordering = false
      return fake as unknown as ChainableCommander // reason: only the calls made
    })
    const aside = jest.spyOn(Job.prototype, 'moveToDelayed')
    const warned = jest.spyOn(Logger.prototype, 'warn')
    try {
      load()
      await until(() => sentBodies().length === 2)

      expect(sentBodies()).toEqual(['uno', 'dos'])
      expect(reading).toHaveBeenCalled()
      expect(aside).not.toHaveBeenCalled()
      expect(warned).not.toHaveBeenCalledWith(expect.stringContaining('Order check failed'))
    } finally {
      reading.mockRestore()
      aside.mockRestore()
      warned.mockRestore()
    }
  })
})
