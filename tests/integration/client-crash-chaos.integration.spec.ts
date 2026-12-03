import { randomUUID } from 'node:crypto'

import { Queue } from 'bullmq'

import { WaDisconnectedError } from '../../src/whatsapp/wa-errors.js'
import { type ChaosGateway, bootGateway } from '../helpers/chaos-app.js'
import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'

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
      // A client that is gone is looked at again every 100 ms and given up after 3 s
      { SEND_NOT_READY_RETRY_MS: '100', SEND_MAX_WAIT_MS: '3000' }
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
  // The jobs of the session that are not finished
  const openJobs = async (): Promise<number> => {
    // Imported here for the same reason as PrismaService below
    const { RedisService } = await import('../../src/infra/redis/redis.service.js')
    const { sendQueueName } = await import('../../src/services/send-queue.service.js')
    const queue = new Queue(sendQueueName(running().sessionId), {
      connection: running().app.get(RedisService).client
    })
    try {
      return await queue.getJobCountByTypes('active', 'waiting', 'prioritized', 'delayed')
    } finally {
      await queue.close()
    }
  }
  const died = (): WaDisconnectedError => new WaDisconnectedError('sendMessage', true)

  describe('with the call in flight', () => {
    it('answers UNKNOWN_OUTCOME and never sends the message again', async () => {
      const text = body('in-flight')
      running().client().failNext('sendMessage', died())

      const answer = await running().send(text)

      expect(answer.statusCode).toBe(502)
      expect(answer.json<{ error: { code: string } }>().error.code).toBe('UNKNOWN_OUTCOME')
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
  })

  describe('before the call', () => {
    it('tries again when the page was gone before the dispatch, and sends it once', async () => {
      const text = body('before')
      running().client().failNext('sendMessage', new WaDisconnectedError('sendMessage', false), 2)

      const answer = await running().send(text)

      expect(answer.statusCode).toBe(201)
      expect(dispatchesOf(text)).toBe(3)
      expect(deliveredOf(text)).toBe(1)
    }, 30_000)

    it('gives up with the real failure when the client does not come back in SEND_MAX_WAIT_MS', async () => {
      const text = body('gone')
      running().client().disconnect()

      const startedAt = Date.now()
      const answer = await running().send(text)

      // The processor kept looking at the client until the budget ran out
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2500)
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
