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
// Time for a repeat of a delivery to show, if there were one
const HELD_SETTLE_MS = 2000

const GATEWAY_ENV = {
  WEBHOOK_PRIVATE_HOST_ALLOWLIST: LOOPBACK,
  // So few attempts that an outage which spent them would end in dead letters
  WEBHOOK_MAX_ATTEMPTS: '2',
  WEBHOOK_BACKOFF_MS: '20',
  PER_CHAT_MIN_INTERVAL_MS: String(CHAT_INTERVAL_MS),
  INBOUND_ORDER_WINDOW_MS: '50',
  INBOUND_ORDER_MAX_HOLD_MS: '500'
}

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
    gateway = await bootGateway({ DATABASE_URL: postgres.url, REDIS_URL: redis.url }, GATEWAY_ENV)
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

  // What any write to a webhook (or a restart) leaves behind: the next event has to read the list
  // from the database. Done once the database is gone, so nothing can read it again in between.
  const forgetWebhookList = async (): Promise<void> => {
    // Loaded here: the configuration is read when the application is first imported
    const { WebhookService } = await import('../../src/services/webhook.service.js')
    gateway.app.get(WebhookService).invalidate()
  }

  it('keeps an event whose webhooks are not in memory and sends it once after the outage', async () => {
    const cold = `cold-${randomUUID()}`
    await postgres.stop()
    try {
      await forgetWebhookList()
      emit(cold)
      await wait(OUTAGE_MS)
      expect(handled()).not.toContain(cold)
    } finally {
      await postgres.start()
    }

    await eventually(() => handled().includes(cold), { what: 'the held event' })
    await wait(HELD_SETTLE_MS)
    expect(handled().filter(id => id === cold)).toHaveLength(1)
    const failed = await gateway.call('GET', `/v1/webhooks/${webhookId}/deliveries?status=failed`)
    expect(failed.json<{ items: unknown[] }>().items).toEqual([])
  }, 120_000)

  it('still has the held event after a restart in the middle of the outage', async () => {
    const kept = `restart-${randomUUID()}`
    await postgres.stop()
    try {
      await forgetWebhookList()
      emit(kept)
      // The event has to be out of the order buffer and held before the process goes
      await wait(OUTAGE_MS)
      await gateway.close()
    } finally {
      await postgres.start()
    }
    expect(handled()).not.toContain(kept)

    gateway = await bootGateway({ DATABASE_URL: postgres.url, REDIS_URL: redis.url }, GATEWAY_ENV)

    await eventually(() => handled().includes(kept), { what: 'the event after the restart' })
    await wait(HELD_SETTLE_MS)
    expect(handled().filter(id => id === kept)).toHaveLength(1)
  }, 180_000)

  const optOut = (chatId: string): void => {
    gateway.client().emit({
      event: 'message',
      data: buildMessageDto({
        id: `stop-${randomUUID()}`,
        chatId,
        from: chatId,
        fromMe: false,
        body: 'STOP',
        sentAt: new Date().toISOString(),
        receivedAt: new Date().toISOString()
      })
    })
  }

  // A send accepted before the outage, to a contact who asks to stop during it, and a restart in
  // the middle: nothing of it may leave, and the contact is on the list once the database is back
  it('never sends to a contact who asked to stop while Postgres was down', async () => {
    const peer = '5215500000001'
    const chatId = `${peer}@c.us`
    const queued = `optout-${randomUUID()}`
    const path = `/v1/sessions/${gateway.sessionId}`
    expect(
      (await gateway.call('PUT', `${path}/send-policy`, { optOutKeywords: ['stop'] })).statusCode
    ).toBe(200)
    const send = (body: string): ReturnType<ChaosGateway['call']> =>
      gateway.call('POST', `${path}/messages?wait=false`, { to: peer, type: 'text', body })
    // The first one starts the per-chat interval, so the second waits for its turn
    expect((await send(`first-${randomUUID()}`)).statusCode).toBe(202)
    expect((await send(queued)).statusCode).toBe(202)
    const left = (): number =>
      gateway
        .client()
        .callsOf('sendMessage')
        .filter(sent => JSON.stringify(sent.args).includes(queued)).length

    await postgres.stop()
    try {
      optOut(chatId)
      await wait(OUTAGE_MS)
      expect(left()).toBe(0)
      await gateway.close()
    } finally {
      await postgres.start()
    }
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      GATEWAY_ENV,
      gateway.sessionId
    )

    await eventually(
      async () => (await gateway.call('GET', `${path}/suppressions`)).body.includes(chatId),
      { what: 'the contact on the suppression list' }
    )
    await wait(OUTAGE_MS)
    expect(left()).toBe(0)
    expect((await send(`after-${randomUUID()}`)).statusCode).toBe(422)
  }, 180_000)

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
