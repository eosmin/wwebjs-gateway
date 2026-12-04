import { randomUUID } from 'node:crypto'

import { type Job, Queue } from 'bullmq'

import type { SendJobData, SendJobResult } from '../../src/services/send-queue.job.js'
import { WaDisconnectedError } from '../../src/whatsapp/wa-errors.js'
import { type ChaosGateway, bootGateway } from '../helpers/chaos-app.js'
import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'
import type { FakeWhatsAppClient } from '../helpers/fake-whatsapp-client.js'

type SendQueue = Queue<SendJobData, SendJobResult>

// Step 10.5: the WhatsApp client dies in the middle of a send. The whole gateway runs against real
// Postgres and Redis (the suite's own containers); the fake client stands in for Chromium and dies
// the way the adapter reports it: `WaDisconnectedError` with `dispatched: true` when the page went
// away with the call in flight (the message may or may not have left), `dispatched: false` when it
// was gone before the call.
describe('the client crashes during a send (chaos)', () => {
  let redis: ChaosContainer
  let postgres: ChaosContainer
  let gateway: ChaosGateway | undefined

  const running = (): ChaosGateway => {
    if (gateway === undefined) throw new Error('the gateway did not boot')
    return gateway
  }

  beforeAll(async () => {
    redis = await startRedis()
    postgres = await startPostgres()
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      // A client that is gone is looked at again every 100 ms and given up after 10 s: longer than the
      // first reconnect of a session, which waits up to 5 s
      { SEND_NOT_READY_RETRY_MS: '100', SEND_MAX_WAIT_MS: '10000' }
    )
    // The first send to a number looks it up on the client and caches the answer. Warming the cache
    // keeps the crash tests from depending on which of them runs first: a lookup against a dead client
    // would answer before anything is queued.
    expect((await running().send(`warm-${randomUUID()}`)).statusCode).toBe(201)
  }, 180_000)

  afterAll(async () => {
    await gateway?.close().catch(() => undefined)
    await removeChaosContainers()
  }, 60_000)

  afterEach(() => {
    // A test that failed between a crash and the reconnect must not leave the client dead
    gateway?.client().reconnect().unscript('sendMessage').clearFailures('sendMessage')
  })

  const dispatchesOf = (body: string): number =>
    running()
      .client()
      .callsOf('sendMessage')
      .filter(call => JSON.stringify(call.args).includes(body)).length
  const deliveredOf = (body: string): number =>
    running()
      .client()
      .sent.filter(message => message.body === body).length
  const body = (label: string): string => `${label}-${randomUUID()}`
  const withQueue = async <T>(read: (queue: SendQueue) => Promise<T>): Promise<T> => {
    // Imported here for the same reason as PrismaService below
    const { RedisService } = await import('../../src/infra/redis/redis.service.js')
    const { sendQueueName } = await import('../../src/services/send-queue.service.js')
    const queue: SendQueue = new Queue(sendQueueName(running().sessionId), {
      connection: running().app.get(RedisService).client
    })
    try {
      return await read(queue)
    } finally {
      await queue.close()
    }
  }
  // The jobs of the session that are not finished
  const openJobs = (): Promise<number> =>
    withQueue(queue => queue.getJobCountByTypes('active', 'waiting', 'prioritized', 'delayed'))
  // The job of a message, as BullMQ recorded its end
  const endedJob = (text: string): Promise<Job<SendJobData, SendJobResult> | undefined> =>
    withQueue(async queue =>
      (await queue.getJobs(['completed'])).find(
        job => job.data.content.type === 'text' && job.data.content.body === text
      )
    )
  const sendsLeftThisHour = async (): Promise<number> => {
    const { SendPolicyService } = await import('../../src/services/send-policy.service.js')
    const usage = await running().app.get(SendPolicyService).usage(running().sessionId)
    return usage.buckets.perHour.available
  }
  const died = (): WaDisconnectedError => new WaDisconnectedError('sendMessage', true)

  describe('with the call in flight', () => {
    it('answers UNKNOWN_OUTCOME and never sends the message again', async () => {
      const text = body('in-flight')
      running().client().failNext('sendMessage', died())

      const answer = await running().send(text)

      expect(answer.statusCode).toBe(502)
      expect(answer.json<{ error: { code: string } }>().error.code).toBe('UNKNOWN_OUTCOME')
      // The job ended there, with the mark it was dispatched under, and not as a BullMQ failure
      // that something could retry
      const job = await endedJob(text)
      expect(job?.finishedOn).toEqual(expect.any(Number))
      expect(job?.failedReason).toBeFalsy()
      expect(job?.data.dispatchedAt).toEqual(expect.any(Number))
      expect(job?.returnvalue.outcome).toMatchObject({
        ok: false,
        error: { code: 'UNKNOWN_OUTCOME' }
      })
      // The browser comes back and the queue goes on: a later message is the proof that the lane
      // moved past the crashed one, and nothing gave the crashed message a second try
      running().client().reconnect()
      expect((await running().send(body('after'))).statusCode).toBe(201)
      expect(dispatchesOf(text)).toBe(1)
      expect(deliveredOf(text)).toBe(0)
    }, 30_000)

    it('answers a repeat of the key with the same failure, without a second dispatch', async () => {
      const text = body('keyed')
      const key = `key-${randomUUID()}`
      running().client().failNext('sendMessage', died())

      const first = await running().send(text, key)
      const second = await running().send(text, key)

      expect(first.statusCode).toBe(502)
      expect(second.statusCode).toBe(502)
      expect(second.headers['idempotent-replayed']).toBe('true')
      expect(second.json<{ error: { code: string } }>().error.code).toBe('UNKNOWN_OUTCOME')
      expect(dispatchesOf(text)).toBe(1)

      // The key holds the failure in Postgres, with the message it was claimed for and none stored
      // Imported here: the module reads the environment when it first loads, and the boot sets it
      const { PrismaService } = await import('../../src/database/prisma.service.js')
      const row = await running()
        .app.get(PrismaService)
        .idempotencyKey.findUnique({
          where: { sessionId_key: { sessionId: running().sessionId, key } }
        })
      expect(row?.status).toBe('failed')
      expect(row?.messageId).toBeNull()
      expect(row?.response).toMatchObject({ ok: false, error: { code: 'UNKNOWN_OUTCOME' } })
    }, 30_000)

    it('refuses the same key with another body, and a new key sends it once', async () => {
      const text = body('resend')
      const key = `key-${randomUUID()}`
      running().client().failNext('sendMessage', died())
      expect((await running().send(text, key)).statusCode).toBe(502)

      const other = await running().send(body('other'), key)
      expect(other.statusCode).toBe(422)
      expect(other.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REUSED')

      // The caller checked the chat, found nothing and sends again on purpose, under a new key
      const again = await running().send(text, `key-${randomUUID()}`)
      expect(again.statusCode).toBe(201)
      expect(deliveredOf(text)).toBe(1)
    }, 30_000)

    it('does not stop the queue: the message behind it goes out once the client is back', async () => {
      const crashed = body('crashed')
      const behind = body('behind')
      // The first call stays in flight until the test lets the browser die under it
      let die = (): void => undefined
      const dying = new Promise<void>(resolve => (die = resolve))
      running()
        .client()
        .script('sendMessage', async () => {
          running().client().unscript('sendMessage')
          await dying
          throw died()
        })

      const first = running().send(crashed)
      await eventually(() => dispatchesOf(crashed) === 1, { what: 'the crashed send' })
      const second = running().send(behind)
      // Both are in the queue, one in hand and one waiting behind it, before anything fails
      await eventually(async () => (await openJobs()) === 2, { what: 'the send queued behind' })
      expect(dispatchesOf(behind)).toBe(0)
      running().client().disconnect()
      die()

      expect((await first).statusCode).toBe(502)
      // The client is looked at again, not given up on, and the message is not lost
      await eventually(() => dispatchesOf(behind) >= 2, { what: 'the retry of the next send' })
      running().client().reconnect()
      expect((await second).statusCode).toBe(201)
      expect(deliveredOf(crashed)).toBe(0)
      expect(deliveredOf(behind)).toBe(1)
    }, 60_000)

    it('rides out a `disconnected` session: the next client gets only the message behind', async () => {
      const crashed = body('dropped')
      const behind = body('waiting')
      const old = running().client()
      let die = (): void => undefined
      const dying = new Promise<void>(resolve => (die = resolve))
      old.script('sendMessage', async () => {
        old.unscript('sendMessage')
        await dying
        throw died()
      })
      const sentBy = (client: FakeWhatsAppClient, text: string): number =>
        client.callsOf('sendMessage').filter(call => JSON.stringify(call.args).includes(text))
          .length

      const first = running().send(crashed)
      await eventually(() => sentBy(old, crashed) === 1, { what: 'the crashed send' })
      const second = running().send(behind)
      await eventually(async () => (await openJobs()) === 2, { what: 'the send queued behind' })
      old.disconnect()
      old.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
      die()

      expect((await first).statusCode).toBe(502)
      // The session manager replaces the client; until that one is ready the message waits
      await eventually(
        () => running().client() !== old && running().client().callsOf('initialize').length > 0,
        { what: 'the reconnect of the session', timeoutMs: 15_000 }
      )
      const next = running().client()
      expect(sentBy(next, behind)).toBe(0)
      expect(await openJobs()).toBe(1)
      next.emit({ event: 'ready', data: {} })

      expect((await second).statusCode).toBe(201)
      expect(sentBy(old, behind)).toBe(0)
      expect(sentBy(next, behind)).toBe(1)
      expect(sentBy(next, crashed)).toBe(0)
    }, 60_000)
  })

  describe('before the call', () => {
    it('tries again when the page was gone before the dispatch, and sends it once', async () => {
      const text = body('before')
      running().client().failNext('sendMessage', new WaDisconnectedError('sendMessage', false), 2)
      const left = await sendsLeftThisHour()

      const answer = await running().send(text)

      expect(answer.statusCode).toBe(201)
      expect(dispatchesOf(text)).toBe(3)
      expect(deliveredOf(text)).toBe(1)
      // Three tries, one message: the budgets were spent once (the bucket refills a little meanwhile)
      expect(left - (await sendsLeftThisHour())).toBeLessThanOrEqual(1)
    }, 30_000)

    it('gives up with the real failure when the client does not come back in SEND_MAX_WAIT_MS', async () => {
      const text = body('gone')
      running().client().disconnect()

      const startedAt = Date.now()
      const answer = await running().send(text)

      // The processor kept looking at the client until the budget ran out
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(9500)
      expect(dispatchesOf(text)).toBeGreaterThanOrEqual(2)
      expect(
        answer.json<{ error: { details?: { dispatched?: boolean } } }>().error.details
      ).toMatchObject({
        dispatched: false
      })
      // Nothing reached the client, so this is a plain failure and not an unknown outcome
      expect(answer.statusCode).toBe(409)
      expect(answer.json<{ error: { code: string } }>().error.code).toBe('SESSION_NOT_READY')
      running().client().reconnect()
      expect(deliveredOf(text)).toBe(0)
    }, 30_000)
  })
})
