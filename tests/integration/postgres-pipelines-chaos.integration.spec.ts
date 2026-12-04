import { randomUUID } from 'node:crypto'

import { type ChaosGateway, PEER, bootGateway } from '../helpers/chaos-app.js'
import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'
import { buildMessageDto } from '../helpers/fake-whatsapp-client.js'
import { WebhookReceiver } from '../helpers/webhook-receiver.js'

const CHAT = `${PEER}@c.us`
const LOOPBACK = '127.0.0.1'
// The second send to a chat waits this long, which is the window to take the database away
const CHAT_INTERVAL_MS = 4000
// Longer than the interval and than one deferral of a delivery (5 to 10 s)
const OUTAGE_MS = 12_000

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// Step 10.10 follow-up: what happens to work that is already inside the gateway while Postgres is
// down: an inbound event, its webhook delivery and a send waiting for its turn. The containers are
// the suite's own.
describe('Postgres outage under the pipelines (chaos)', () => {
  let postgres: ChaosContainer
  let redis: ChaosContainer
  let gateway: ChaosGateway
  const receiver = new WebhookReceiver({ secret: 'pending', ordered: false })
  let webhookId = ''

  beforeAll(async () => {
    postgres = await startPostgres()
    redis = await startRedis()
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      {
        WEBHOOK_PRIVATE_HOST_ALLOWLIST: LOOPBACK,
        // So few attempts that an outage which spent them would end in dead letters
        WEBHOOK_MAX_ATTEMPTS: '2',
        WEBHOOK_BACKOFF_MS: '20',
        PER_CHAT_MIN_INTERVAL_MS: String(CHAT_INTERVAL_MS),
        INBOUND_ORDER_WINDOW_MS: '50',
        INBOUND_ORDER_MAX_HOLD_MS: '500'
      }
    )
    const address = await receiver.start()
    const created = await gateway.call('POST', '/v1/webhooks', {
      url: `${address}/hook`,
      sessionId: gateway.sessionId,
      events: ['message']
    })
    expect(created.statusCode).toBe(201)
    const webhook = created.json<{ id: string; secret: string }>()
    receiver.secret = webhook.secret
    webhookId = webhook.id
  }, 180_000)

  afterAll(async () => {
    await gateway?.close().catch(() => undefined)
    await receiver.stop()
    await removeChaosContainers()
  }, 60_000)

  afterEach(async () => {
    await postgres.ensureRunning()
  }, 60_000)

  const emit = (id: string): void => {
    gateway.client().emit({
      event: 'message',
      data: buildMessageDto({
        id,
        chatId: CHAT,
        from: CHAT,
        fromMe: false,
        body: `text of ${id}`,
        sentAt: new Date().toISOString(),
        receivedAt: new Date().toISOString()
      })
    })
  }
  const handled = (): string[] => receiver.handled.map(item => (item.data as { id: string }).id)

  it('keeps the delivery of an event that arrives during the outage and sends it once after it', async () => {
    // The list of webhooks of the session is read, and kept, with the first event
    const before = `before-${randomUUID()}`
    emit(before)
    await eventually(() => handled().includes(before), { what: 'the first event to be delivered' })

    const during = `during-${randomUUID()}`
    await postgres.stop()
    try {
      emit(during)
      await wait(OUTAGE_MS)
      expect(handled()).not.toContain(during)
    } finally {
      await postgres.start()
    }

    await eventually(() => handled().includes(during), { what: 'the event after the outage' })
    expect(handled().filter(id => id === during)).toHaveLength(1)
    // It could not be stored when it was dispatched, and nothing of it became a dead letter
    const failed = await gateway.call('GET', `/v1/webhooks/${webhookId}/deliveries?status=failed`)
    expect(failed.json<{ items: unknown[] }>().items).toEqual([])
  }, 120_000)

  it('holds a send that waits for its turn while Postgres is down, and sends it once after', async () => {
    const sentTimes = (body: string): number =>
      gateway
        .client()
        .callsOf('sendMessage')
        .filter(sent => JSON.stringify(sent.args).includes(body)).length
    const first = `first-${randomUUID()}`
    const held = `held-${randomUUID()}`
    expect((await gateway.send(first)).statusCode).toBe(201)
    const accepted = await gateway.call(
      'POST',
      `/v1/sessions/${gateway.sessionId}/messages?wait=false`,
      {
        to: PEER,
        type: 'text',
        body: held
      }
    )
    expect(accepted.statusCode).toBe(202)

    await postgres.stop()
    try {
      await wait(OUTAGE_MS)
      // The policy could not be checked, so nothing left
      expect(sentTimes(held)).toBe(0)
    } finally {
      await postgres.start()
    }

    await eventually(() => sentTimes(held) > 0, { what: 'the held send to leave' })
    await wait(CHAT_INTERVAL_MS)
    expect(sentTimes(held)).toBe(1)
  }, 120_000)
})
