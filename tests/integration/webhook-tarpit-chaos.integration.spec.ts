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
const CONCURRENCY = 4
const CAP = 2
// Long enough that a healthy webhook which waited for it would be far past the wait of the assertion
const TIMEOUT_MS = 20_000

// Step 10.4: one webhook that never answers must not delay the others. It is its own file because the
// configuration (a long timeout) is read once per process, and the storm suite needs a short one.
describe('a webhook that never answers (chaos)', () => {
  let redis: ChaosContainer
  let postgres: ChaosContainer
  let gateway: ChaosGateway
  const receivers: WebhookReceiver[] = []

  beforeAll(async () => {
    redis = await startRedis()
    postgres = await startPostgres()
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      {
        WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
        WEBHOOK_MAX_ATTEMPTS: '3',
        WEBHOOK_BACKOFF_MS: '20',
        WEBHOOK_TIMEOUT_MS: String(TIMEOUT_MS),
        WEBHOOK_WORKER_CONCURRENCY: String(CONCURRENCY),
        WEBHOOK_MAX_CONCURRENT_PER_WEBHOOK: String(CAP),
        INBOUND_ORDER_WINDOW_MS: '50',
        INBOUND_ORDER_MAX_HOLD_MS: '500'
      }
    )
  }, 180_000)

  afterAll(async () => {
    // Releases what the tarpit holds, so closing does not wait for the timeout
    for (const receiver of receivers) receiver.hang(false)
    await gateway?.close().catch(() => undefined)
    await Promise.all(receivers.map(receiver => receiver.stop()))
    await removeChaosContainers()
  }, 120_000)

  async function hook(): Promise<WebhookReceiver> {
    const receiver = new WebhookReceiver({ secret: 'pending', ordered: false })
    receivers.push(receiver)
    const address = await receiver.start()
    const response = await gateway.call('POST', '/v1/webhooks', {
      url: `${address}/hook`,
      sessionId: gateway.sessionId,
      events: ['message']
    })
    expect(response.statusCode).toBe(201)
    receiver.secret = response.json<{ secret: string }>().secret
    return receiver
  }

  it('does not hold the deliveries of the other webhooks behind its own', async () => {
    const tarpit = await hook()
    const healthy = await hook()
    tarpit.hang(true)

    // More events than the worker has slots: with no limit per webhook the tarpit takes every slot
    const ids = Array.from({ length: CONCURRENCY * 3 }, (_, n) => `tarpit-${n}`)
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

    // The deadline is a fraction of the timeout of the tarpit: it is not a measure of speed, only a
    // bound on how long the healthy webhook may be kept waiting by a receiver that holds its requests
    await eventually(() => healthy.handled.length === ids.length, {
      timeoutMs: TIMEOUT_MS / 2,
      what: 'the healthy webhook to receive every event while the other one hangs'
    })
    expect(tarpit.hung).toBeGreaterThan(0)
    expect(tarpit.handled).toEqual([])
    // The cap itself, not only that the healthy webhook got through: the tarpit never held more than 2
    expect(tarpit.peakHung).toBeGreaterThanOrEqual(1)
    expect(tarpit.peakHung).toBeLessThanOrEqual(CAP)

    // The tarpit wakes up: what it held (and what waited behind its limit) is delivered, once each
    tarpit.hang(false)
    await eventually(() => tarpit.handled.length === ids.length, {
      what: 'the deliveries of the tarpit to arrive once it answers'
    })
    const got = tarpit.handled.map(item => (item.data as { id: string }).id)
    expect([...got].sort()).toEqual([...ids].sort())
    expect(new Set(tarpit.handled.map(item => item.deliveryId)).size).toBe(ids.length)
  }, 90_000)
})
