import { type ChaosGateway, bootGateway } from '../helpers/chaos-app.js'
import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'
import { buildMessageDto } from '../helpers/fake-whatsapp-client.js'
import { WebhookReceiver } from '../helpers/webhook-receiver.js'

const CHAT = '5215500000001@c.us'
const LOOPBACK = '127.0.0.1'
const THRESHOLD = 5
const COOLDOWN_MS = 1000
const CONCURRENCY = 4
const BACKLOG = 150

interface Delivery {
  id: string
  status: string
  attempts: number
}

interface Pause {
  consecutiveFailures: number
}

// ADR 0034: a consumer that stays down is paused. What is asserted is what a consumer and an owner
// see: few requests while it is down, nothing lost, and every event delivered once when it is back.
describe('a webhook paused by the circuit breaker (chaos)', () => {
  let redis: ChaosContainer
  let postgres: ChaosContainer
  let gateway: ChaosGateway
  const receivers: WebhookReceiver[] = []
  const webhookIds: string[] = []
  let counter = 0

  beforeAll(async () => {
    redis = await startRedis()
    postgres = await startPostgres()
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      {
        WEBHOOK_PRIVATE_HOST_ALLOWLIST: LOOPBACK,
        WEBHOOK_BACKOFF_MS: '20',
        WEBHOOK_WORKER_CONCURRENCY: String(CONCURRENCY),
        WEBHOOK_BREAKER_THRESHOLD: String(THRESHOLD),
        WEBHOOK_BREAKER_COOLDOWN_MS: String(COOLDOWN_MS),
        INBOUND_ORDER_WINDOW_MS: '50',
        INBOUND_ORDER_MAX_HOLD_MS: '500'
      }
    )
  }, 180_000)

  afterEach(async () => {
    for (const id of webhookIds.splice(0)) await gateway.call('DELETE', `/v1/webhooks/${id}`)
    await Promise.all(receivers.splice(0).map(receiver => receiver.stop()))
  }, 60_000)

  afterAll(async () => {
    await gateway?.close().catch(() => undefined)
    await removeChaosContainers()
  }, 60_000)

  // A webhook on the session of the gateway that points at a receiver of its own
  async function hook(): Promise<{ id: string; receiver: WebhookReceiver }> {
    const receiver = new WebhookReceiver({ secret: 'pending', ordered: false })
    receivers.push(receiver)
    const address = await receiver.start()
    const response = await gateway.call('POST', '/v1/webhooks', {
      url: `${address}/hook`,
      sessionId: gateway.sessionId,
      events: ['message']
    })
    expect(response.statusCode).toBe(201)
    const created = response.json<{ id: string; secret: string }>()
    receiver.secret = created.secret
    webhookIds.push(created.id)
    return { id: created.id, receiver }
  }

  function emit(count: number): string[] {
    const ids = Array.from({ length: count }, () => {
      counter += 1
      return `storm-${counter}`
    })
    for (const id of ids) {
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
    return ids
  }

  const pauseOf = async (webhookId: string): Promise<Pause | null> =>
    (await gateway.call('GET', `/v1/webhooks/${webhookId}`)).json<{ paused: Pause | null }>().paused

  // Every row, a page at a time: the backlog is longer than one
  async function allRows(webhookId: string): Promise<Delivery[]> {
    const rows: Delivery[] = []
    let cursor: string | null = null
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
      const page = (
        await gateway.call('GET', `/v1/webhooks/${webhookId}/deliveries?limit=200${query}`)
      ).json<{ items: Delivery[]; nextCursor: string | null }>()
      rows.push(...page.items)
      cursor = page.nextCursor
    } while (cursor !== null)
    return rows
  }

  function expectEveryEventOnce(receiver: WebhookReceiver, ids: string[]): void {
    const handled = receiver.handled.map(item => (item.data as { id: string }).id)
    expect(handled.sort()).toEqual([...ids].sort())
    expect(receiver.acknowledged).toHaveLength(ids.length)
    expect(receiver.rejected).toEqual([])
  }

  it('stops asking a consumer that is down, keeps every event and delivers each once when it is back', async () => {
    const { id, receiver } = await hook()
    receiver.failAll(500)

    const ids = emit(BACKLOG)
    await eventually(async () => (await pauseOf(id)) !== null, { what: 'the pause' })
    // Counted as the pause is seen: only the requests already out can add to the threshold
    expect(receiver.requests.length).toBeLessThanOrEqual(THRESHOLD + CONCURRENCY)
    await eventually(async () => (await allRows(id)).length === BACKLOG, { what: 'the backlog' })
    const before = receiver.requests.length
    const watched = 5 * COOLDOWN_MS
    await new Promise(resolve => setTimeout(resolve, watched))

    // One try per pause, where every event would have cost an attempt of its own
    expect(receiver.requests.length - before).toBeLessThanOrEqual(watched / COOLDOWN_MS + 1)
    expect((await allRows(id)).filter(row => row.status === 'pending')).toHaveLength(BACKLOG)

    receiver.failAll(undefined)
    await eventually(async () => (await allRows(id)).every(row => row.status === 'success'), {
      what: 'every delivery',
      timeoutMs: 60_000
    })

    expect(await pauseOf(id)).toBeNull()
    expectEveryEventOnce(receiver, ids)
  }, 120_000)

  it('ends the pause on request', async () => {
    const { id, receiver } = await hook()
    receiver.failAll(500)
    const ids = emit(THRESHOLD + 3)
    await eventually(async () => (await pauseOf(id)) !== null, { what: 'the pause' })
    receiver.failAll(undefined)

    const resumed = await gateway.call('POST', `/v1/webhooks/${id}/resume`)

    expect(resumed.statusCode).toBe(200)
    expect(resumed.json<{ paused: Pause | null }>().paused).toBeNull()
    await eventually(async () => (await allRows(id)).every(row => row.status === 'success'), {
      what: 'every delivery'
    })
    expectEveryEventOnce(receiver, ids)
  }, 60_000)
})
