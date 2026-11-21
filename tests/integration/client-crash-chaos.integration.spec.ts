import { randomUUID } from 'node:crypto'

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
  let gateway: ChaosGateway

  beforeAll(async () => {
    redis = await startRedis()
    postgres = await startPostgres()
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      // A client that is gone is looked at again every 100 ms and given up after 3 s
      { SEND_NOT_READY_RETRY_MS: '100', SEND_MAX_WAIT_MS: '3000' }
    )
  }, 120_000)

  afterAll(async () => {
    await gateway.close().catch(() => undefined)
    await removeChaosContainers()
  }, 60_000)

  afterEach(() => {
    // A test that failed between a crash and the reconnect must not leave the client dead
    gateway.client().reconnect().unscript('sendMessage')
  })

  const dispatchesOf = (body: string): number =>
    gateway
      .client()
      .callsOf('sendMessage')
      .filter(call => JSON.stringify(call.args).includes(body)).length
  const deliveredOf = (body: string): number =>
    gateway.client().sent.filter(message => message.body === body).length
  const body = (label: string): string => `${label}-${randomUUID()}`
  const died = (): WaDisconnectedError => new WaDisconnectedError('sendMessage', true)

  describe('with the call in flight', () => {
    it('answers UNKNOWN_OUTCOME and never sends the message again', async () => {
      const text = body('in-flight')
      gateway.client().failNext('sendMessage', died())

      const answer = await gateway.send(text)

      expect(answer.statusCode).toBe(502)
      expect(answer.json<{ error: { code: string } }>().error.code).toBe('UNKNOWN_OUTCOME')
      // The browser comes back; nothing gives the message a second try
      gateway.client().reconnect()
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(dispatchesOf(text)).toBe(1)
      expect(deliveredOf(text)).toBe(0)
    }, 30_000)

    it('answers a repeat of the key with the same failure, without a second dispatch', async () => {
      const text = body('keyed')
      const key = `key-${randomUUID()}`
      gateway.client().failNext('sendMessage', died())

      const first = await gateway.send(text, key)
      const second = await gateway.send(text, key)

      expect(first.statusCode).toBe(502)
      expect(second.statusCode).toBe(502)
      expect(second.headers['idempotent-replayed']).toBe('true')
      expect(second.json<{ error: { code: string } }>().error.code).toBe('UNKNOWN_OUTCOME')
      expect(dispatchesOf(text)).toBe(1)
    }, 30_000)

    it('refuses the same key with another body, and a new key sends it once', async () => {
      const text = body('resend')
      const key = `key-${randomUUID()}`
      gateway.client().failNext('sendMessage', died())
      expect((await gateway.send(text, key)).statusCode).toBe(502)

      const other = await gateway.send(body('other'), key)
      expect(other.statusCode).toBe(409)
      expect(other.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REUSED')

      // The caller checked the chat, found nothing and sends again on purpose, under a new key
      const again = await gateway.send(text, `key-${randomUUID()}`)
      expect(again.statusCode).toBe(201)
      expect(deliveredOf(text)).toBe(1)
    }, 30_000)

    it('does not stop the queue: the message behind it goes out once the client is back', async () => {
      const crashed = body('crashed')
      const behind = body('behind')
      gateway.client().failNext('sendMessage', died())

      // Both are accepted together; the queue runs them one at a time, in order
      const [first, second] = await Promise.all([
        gateway.send(crashed),
        (async () => {
          await eventually(() => dispatchesOf(crashed) === 1, { what: 'the crashed send' })
          gateway.client().disconnect()
          const pending = gateway.send(behind)
          // The client is looked at again, not given up on, and the message is not lost
          await eventually(() => dispatchesOf(behind) >= 2, { what: 'the retry of the next send' })
          gateway.client().reconnect()
          return pending
        })()
      ])

      expect(first.statusCode).toBe(502)
      expect(second.statusCode).toBe(201)
      expect(deliveredOf(crashed)).toBe(0)
      expect(deliveredOf(behind)).toBe(1)
    }, 60_000)
  })

  describe('before the call', () => {
    it('tries again when the page was gone before the dispatch, and sends it once', async () => {
      const text = body('before')
      gateway.client().failNext('sendMessage', new WaDisconnectedError('sendMessage', false), 2)

      const answer = await gateway.send(text)

      expect(answer.statusCode).toBe(201)
      expect(dispatchesOf(text)).toBe(3)
      expect(deliveredOf(text)).toBe(1)
    }, 30_000)

    it('gives up with the real failure when the client does not come back in SEND_MAX_WAIT_MS', async () => {
      const text = body('gone')
      gateway.client().disconnect()

      const answer = await gateway.send(text)

      // Nothing reached the client, so this is a plain failure and not an unknown outcome
      expect(answer.statusCode).toBe(409)
      expect(answer.json<{ error: { code: string } }>().error.code).toBe('SESSION_NOT_READY')
      gateway.client().reconnect()
      expect(deliveredOf(text)).toBe(0)
    }, 30_000)
  })
})
