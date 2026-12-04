import { Redis } from 'ioredis'

import { WaDisconnectedError } from '../../src/whatsapp/wa-errors.js'
import { ADMIN, type ChaosGateway, PEER, bootGateway } from '../helpers/chaos-app.js'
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
// A file of 5 MB, the largest a webhook carries inline by default
const FILE_BYTES = 5 * 1024 * 1024
const FILE = Buffer.alloc(FILE_BYTES, 1).toString('base64')
// What Redis may grow by before it refuses writes: room for a few of those files and no more. It is a
// limit inside the container of the suite, so the load is bounded whatever the machine has
const HEADROOM_BYTES = 40 * 1024 * 1024
const EVENTS = 12

interface SendJobBody {
  status: string
  error?: { code: string }
}

interface Delivery {
  id: string
  status: string
  lastError: string | null
}

// Step 12.5 / 10.4: Redis at `maxmemory` with `noeviction`, filled by webhooks that carry media inline
// for a consumer that is down. The gateway must degrade, not crash, and lose nothing it accepted.
describe('a Redis with no memory left (chaos)', () => {
  let redis: ChaosContainer
  let postgres: ChaosContainer
  let gateway: ChaosGateway
  let admin: Redis
  let receiver: WebhookReceiver
  let webhookId: string

  beforeAll(async () => {
    redis = await startRedis()
    postgres = await startPostgres()
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      {
        WEBHOOK_PRIVATE_HOST_ALLOWLIST: LOOPBACK,
        WEBHOOK_MAX_ATTEMPTS: '6',
        // Long enough for the jobs to stay in Redis while the consumer is down
        WEBHOOK_BACKOFF_MS: '4000',
        INBOUND_ORDER_WINDOW_MS: '50',
        INBOUND_ORDER_MAX_HOLD_MS: '500',
        SEND_NOT_READY_RETRY_MS: '200'
      }
    )
    admin = new Redis(redis.url)
    gateway.client().script('downloadMedia', () => ({ mimetype: 'image/png', data: FILE }))
    receiver = new WebhookReceiver({ secret: 'pending', ordered: false })
    const address = await receiver.start()
    const response = await gateway.call('POST', '/v1/webhooks', {
      url: `${address}/hook`,
      sessionId: gateway.sessionId,
      events: ['message'],
      mediaMode: 'inline'
    })
    expect(response.statusCode).toBe(201)
    const created = response.json<{ id: string; secret: string }>()
    webhookId = created.id
    receiver.secret = created.secret
  }, 180_000)

  afterAll(async () => {
    admin?.disconnect()
    await gateway?.close().catch(() => undefined)
    await receiver?.stop()
    await removeChaosContainers()
  }, 60_000)

  const infoNumber = async (field: string): Promise<number> =>
    Number(new RegExp(`^${field}:(\\d+)`, 'm').exec(await admin.info('memory'))?.[1])

  const limitMemory = async (headroomBytes: number): Promise<void> => {
    await admin.config(
      'SET',
      'maxmemory',
      String((await infoNumber('used_memory')) + headroomBytes)
    )
  }

  const rows = async (): Promise<Delivery[]> =>
    (await gateway.call('GET', `/v1/webhooks/${webhookId}/deliveries?limit=200`)).json<{
      items: Delivery[]
    }>().items

  function emit(prefix: string, count: number): void {
    for (let n = 0; n < count; n += 1) {
      const id = `${prefix}-${n}`
      gateway.client().emit({
        event: 'message',
        data: buildMessageDto({
          id,
          chatId: CHAT,
          from: CHAT,
          fromMe: false,
          body: `text of ${id}`,
          type: 'image',
          hasMedia: true,
          media: { mimetype: 'image/png', size: FILE_BYTES, downloadUrl: `/v1/media/${id}` },
          sentAt: new Date().toISOString(),
          receivedAt: new Date().toISOString()
        })
      })
    }
  }

  const media = (key: string) =>
    gateway.call(
      'POST',
      `/v1/sessions/${gateway.sessionId}/messages?wait=false`,
      { to: PEER, type: 'media', source: { base64: FILE, mimetype: 'image/png' } },
      { ...ADMIN, 'idempotency-key': key }
    )
  const statusOf = async (jobId: string): Promise<SendJobBody> =>
    (
      await gateway.call('GET', `/v1/sessions/${gateway.sessionId}/send-jobs/${jobId}`)
    ).json<SendJobBody>()
  const sentBodies = (): string[] => gateway.client().sent.map(message => message.body)
  const notQueued = async (): Promise<number> =>
    Number(
      /^gw_webhook_deliveries_total\{result="not_queued"\} (\d+)/m.exec(
        (await gateway.call('GET', '/metrics')).body
      )?.[1] ?? 0
    )

  it('degrades to not queued, refuses what does not fit and recovers, without crashing', async () => {
    receiver.failAll(500)
    // A send the gateway accepted before the memory ran out, and that cannot go out yet
    gateway.client().failNext('sendMessage', new WaDisconnectedError('sendMessage', false), 100_000)
    const accepted = await gateway.call(
      'POST',
      `/v1/sessions/${gateway.sessionId}/messages?wait=false`,
      { to: PEER, type: 'text', body: 'accepted before' }
    )
    expect(accepted.statusCode).toBe(202)
    const { jobId } = accepted.json<{ jobId: string }>()

    await limitMemory(HEADROOM_BYTES)
    emit('flood', EVENTS)

    await eventually(async () => (await notQueued()) > 0, {
      what: 'a delivery that Redis refused',
      timeoutMs: 90_000
    })
    await eventually(
      async () => (await rows()).some(row => row.lastError === 'The delivery could not be queued'),
      { what: 'the refused delivery in the dead letters' }
    )

    // From here Redis is over its limit, so it refuses every write that needs memory
    await admin.config('SET', 'maxmemory', '1mb')

    // A send that does not fit is refused as what it is, with nothing queued and its key free
    const refused = await media('during-oom')
    expect(refused.statusCode).toBe(503)
    expect(refused.json()).toMatchObject({
      error: { code: 'QUEUE_UNAVAILABLE', details: { queued: false } }
    })
    expect(refused.headers['retry-after']).toBeDefined()
    expect((await gateway.call('GET', '/health')).statusCode).toBe(200)

    // Memory comes back and the consumer with it
    await admin.config('SET', 'maxmemory', '0')
    receiver.failAll(undefined)
    gateway.client().clearFailures('sendMessage')

    const retried = await media('during-oom')
    expect(retried.statusCode).toBe(202)
    await eventually(
      async () => (await statusOf(retried.json<{ jobId: string }>().jobId)).status === 'sent',
      { what: 'the send that had been refused', timeoutMs: 120_000 }
    )
    // The one accepted before went out once, never twice; a lock lost to the full Redis may leave its
    // end unknown, which is said and not hidden
    await eventually(async () => ['sent', 'failed'].includes((await statusOf(jobId)).status), {
      what: 'the send accepted before',
      timeoutMs: 120_000
    })
    expect(sentBodies().filter(body => body === 'accepted before')).toHaveLength(1)
    const ended = await statusOf(jobId)
    if (ended.status === 'failed') expect(ended.error?.code).toBe('UNKNOWN_OUTCOME')

    await eventually(
      async () => {
        await gateway.call('POST', `/v1/webhooks/${webhookId}/deliveries/retry-failed`)
        const found = await rows()
        return found.length === EVENTS && found.every(row => row.status === 'success')
      },
      {
        what: 'every event to get through, the ones Redis could not number included',
        timeoutMs: 120_000,
        everyMs: 2000
      }
    )
    // Every message reached the consumer: none was lost to the full Redis
    expect(new Set(receiver.handled.map(item => (item.data as { id: string }).id)).size).toBe(
      EVENTS
    )
  }, 400_000)
})
