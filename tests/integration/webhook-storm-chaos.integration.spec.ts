import { type Queue } from 'bullmq'

import type { RetentionService } from '../../src/services/retention.service.js'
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
const MAX_ATTEMPTS = 3
// Long enough for a real answer on a loaded machine; only the hanging receiver pays it in full
const TIMEOUT_MS = 2000

interface Delivery {
  id: string
  status: string
  attempts: number
  lastStatusCode: number | null
  lastError: string | null
}

// Step 10.4: a consumer that answers 500 or does not answer at all. The containers are the suite's
// own and the receiver is the reference receiver of docs/webhooks.md, so what is asserted is what a
// consumer sees: every event reaches it, none is lost and none is handled twice, whatever the storm.
describe('a storm of failing webhook consumers (chaos)', () => {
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
        WEBHOOK_MAX_ATTEMPTS: String(MAX_ATTEMPTS),
        // This suite is about attempts that run out; the pause is webhook-breaker-chaos
        WEBHOOK_BREAKER_THRESHOLD: '0',
        WEBHOOK_BACKOFF_MS: '20',
        WEBHOOK_TIMEOUT_MS: String(TIMEOUT_MS),
        WEBHOOK_WORKER_CONCURRENCY: '4',
        INBOUND_ORDER_WINDOW_MS: '50',
        INBOUND_ORDER_MAX_HOLD_MS: '500'
      }
    )
  }, 180_000)

  afterEach(async () => {
    await redis.ensureRunning()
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

  const rowsOf = async (webhookId: string): Promise<Delivery[]> =>
    (await gateway.call('GET', `/v1/webhooks/${webhookId}/deliveries?limit=200`)).json<{
      items: Delivery[]
    }>().items
  const settledAs = (webhookId: string, status: string, count: number): Promise<void> =>
    eventually(
      async () => (await rowsOf(webhookId)).filter(row => row.status === status).length >= count,
      { what: `${count} ${status} deliveries` }
    )
  const handledIds = (receiver: WebhookReceiver): string[] =>
    receiver.handled.map(item => (item.data as { id: string }).id)

  // What a consumer needs of at-least-once delivery: every event once, and a repeat that carries the
  // delivery id of the first
  function expectEveryEventOnce(receiver: WebhookReceiver, ids: string[]): void {
    expect([...handledIds(receiver)].sort()).toEqual([...ids].sort())
    const deliveryIds = new Set(receiver.handled.map(item => item.deliveryId))
    expect(deliveryIds.size).toBe(ids.length)
    // On the wire: the gateway was told once per event that it was delivered, never sent again after a 200
    expect(receiver.acknowledged).toHaveLength(ids.length)
    expect(receiver.rejected).toEqual([])
  }

  it('keeps every event of a storm of 500s as a dead letter and delivers each once when it ends', async () => {
    const { id, receiver } = await hook()
    receiver.failAll(500)

    const ids = emit(12)
    await settledAs(id, 'failed', ids.length)

    // Each delivery was tried MAX_ATTEMPTS times, as one delivery, and none got through
    const rows = await rowsOf(id)
    expect(rows.every(row => row.attempts === MAX_ATTEMPTS && row.lastStatusCode === 500)).toBe(
      true
    )
    expect(receiver.requests).toHaveLength(ids.length * MAX_ATTEMPTS)
    expect(receiver.handled).toEqual([])

    receiver.failAll(undefined)
    const retried = await gateway.call('POST', `/v1/webhooks/${id}/deliveries/retry-failed`)
    expect(retried.json()).toEqual({ retried: ids.length, more: false })
    await settledAs(id, 'success', ids.length)

    expectEveryEventOnce(receiver, ids)
  })

  it('absorbs a storm that ends before the attempts run out, with no dead letter and no repeat', async () => {
    const { id, receiver } = await hook()
    // Fewer failures than attempts (MAX_ATTEMPTS is 3): whichever deliveries take them, each still
    // has an attempt left, so every delivery gets through by itself
    receiver.failNext(500, 503)

    const ids = emit(6)
    await settledAs(id, 'success', ids.length)

    expect(await rowsOf(id)).toHaveLength(ids.length)
    expect(receiver.requests).toHaveLength(ids.length + 2)

    expectEveryEventOnce(receiver, ids)
  })

  it('treats a consumer that never answers as a failure of the attempt and keeps the event', async () => {
    const { id, receiver } = await hook()
    receiver.hang(true)

    const ids = emit(3)
    await settledAs(id, 'failed', ids.length)

    const rows = await rowsOf(id)
    expect(rows.every(row => row.attempts === MAX_ATTEMPTS && row.lastStatusCode === null)).toBe(
      true
    )
    expect(
      rows.every(row => row.lastError === `The receiver did not answer in ${TIMEOUT_MS} ms`)
    ).toBe(true)
    receiver.hang(false)
    expect(receiver.handled).toEqual([])

    const retried = await gateway.call('POST', `/v1/webhooks/${id}/deliveries/retry-failed`)
    expect(retried.json()).toEqual({ retried: ids.length, more: false })
    await settledAs(id, 'success', ids.length)
    expectEveryEventOnce(receiver, ids)
  }, 60_000)

  // The guard of each attempt (a host that is no longer allowed gets no request) is the processor spec
  it('keeps refusing a private or metadata address as a new webhook while the storm lasts', async () => {
    const { id, receiver } = await hook()
    receiver.failAll(500)
    const ids = emit(3)
    await eventually(() => receiver.requests.length > 0, { what: 'the storm to start' })

    for (const url of ['http://169.254.169.254/latest', 'http://10.0.0.5/hook']) {
      const refused = await gateway.call('POST', '/v1/webhooks', {
        url,
        sessionId: gateway.sessionId
      })
      expect(refused.statusCode).toBe(400)
    }
    await settledAs(id, 'failed', ids.length)
  })

  it('refuses to retry while Redis is down, keeps the dead letters, and delivers them once it is back', async () => {
    const { id, receiver } = await hook()
    receiver.failAll(500)
    const ids = emit(3)
    await settledAs(id, 'failed', ids.length)
    receiver.failAll(undefined)

    await redis.stop()
    const refused = await gateway.call('POST', `/v1/webhooks/${id}/deliveries/retry-failed`)
    expect(refused.statusCode).toBe(503)
    expect(refused.json()).toMatchObject({ error: { code: 'QUEUE_UNAVAILABLE' } })
    expect(refused.headers['retry-after']).toBeDefined()
    expect(JSON.stringify(refused.json())).not.toMatch(/ioredis|ECONNREFUSED|127\.0\.0\.1/)
    await redis.start()
    await eventually(async () => (await gateway.call('GET', '/ready')).statusCode === 200, {
      what: 'the gateway to be ready'
    })

    // The deliveries the refused call touched are dead letters again, none is left pending for ever
    const rows = await rowsOf(id)
    expect(rows.filter(row => row.status === 'pending')).toEqual([])
    expect(rows.filter(row => row.status === 'success')).toEqual([])

    await gateway.call('POST', `/v1/webhooks/${id}/deliveries/retry-failed`)
    await settledAs(id, 'success', ids.length)
    expectEveryEventOnce(receiver, ids)
  })

  describe('the sweep of stale pending deliveries', () => {
    // The listing of the API gives 200 rows a page, so 200 is what the test can read back in full
    const STORM = 200
    let queue: Queue

    let retention: RetentionService

    beforeAll(async () => {
      // The gateway is booted, so the configuration these modules read is set
      const { DeliveryQueueService } = await import('../../src/services/delivery-queue.service.js')
      const { RetentionService } = await import('../../src/services/retention.service.js')
      gateway.app.get(DeliveryQueueService).watchQueues(queues => {
        queue = queues[0] as Queue
      })
      retention = gateway.app.get(RetentionService)
    })

    afterEach(async () => {
      await queue.resume()
    })

    it('leaves the deliveries that have a job and closes the ones that lost it, under a storm', async () => {
      const { id } = await hook()
      // A storm of events waiting for a worker that is held back
      await queue.pause()
      emit(STORM)
      // Every event stored and queued: the rows are written before their jobs, so the jobs are the last to land
      await eventually(async () => (await queue.getWaitingCount()) >= STORM, {
        what: 'the jobs to be queued'
      })
      expect(await rowsOf(id)).toHaveLength(STORM)
      const stale = new Date(Date.now() + 31 * 60_000)

      const withJobs = await retention.sweepPending(stale)
      expect(withJobs).toEqual({ failed: 0, delivered: 0, alive: STORM })

      // The queue loses its jobs (a flush, an eviction): the rows are left pending with nothing to run them
      await queue.drain()
      const lost = await retention.sweepPending(stale)
      expect(lost).toEqual({ failed: STORM, delivered: 0, alive: 0 })
      const rows = await rowsOf(id)
      expect(rows.filter(row => row.status === 'pending')).toEqual([])
      expect(rows.every(row => row.status === 'failed')).toBe(true)
    }, 120_000)
  })
})
