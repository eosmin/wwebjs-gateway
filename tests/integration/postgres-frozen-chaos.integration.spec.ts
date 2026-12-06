import { randomUUID } from 'node:crypto'

import { Client } from 'pg'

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

const CHAT = `${PEER}@c.us`
const LOOPBACK = '127.0.0.1'
const QUERY_TIMEOUT_MS = 2000
// An answer later than this means the query was not bounded: the timeout, a wait for a free
// connection (5 s at most) and room for a busy machine
const ANSWER_BOUND_MS = 15_000
// Longer than the query timeout, the per-chat interval and one deferral of a delivery (5 to 10 s)
const OUTAGE_MS = 12_000
const CHAT_INTERVAL_MS = 4000
const SETTLE_MS = 2000

const GATEWAY_ENV = {
  DATABASE_QUERY_TIMEOUT_MS: String(QUERY_TIMEOUT_MS),
  WEBHOOK_PRIVATE_HOST_ALLOWLIST: LOOPBACK,
  // So few attempts that an outage which spent them would end in dead letters
  WEBHOOK_MAX_ATTEMPTS: '2',
  WEBHOOK_BACKOFF_MS: '20',
  PER_CHAT_MIN_INTERVAL_MS: String(CHAT_INTERVAL_MS),
  INBOUND_ORDER_WINDOW_MS: '50',
  INBOUND_ORDER_MAX_HOLD_MS: '500'
}

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

type Answer = Awaited<ReturnType<ChaosGateway['call']>>

// Debt L156c (TDD §6.14): a Postgres that is frozen, not stopped. Its sockets stay open and nothing
// comes back, so no query fails by itself: only the gateway's own bound ends it. The containers are
// the suite's own.
describe('Postgres frozen (chaos)', () => {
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
    await postgres?.ensureRunning().catch(() => undefined)
    await gateway?.close().catch(() => undefined)
    await receiver.stop()
    await removeChaosContainers()
  }, 90_000)

  afterEach(async () => {
    await postgres.ensureRunning()
    await eventually(async () => (await gateway.call('GET', '/ready')).statusCode === 200, {
      what: '/ready after the freeze'
    })
  }, 90_000)

  const frozen = async (work: () => Promise<void>): Promise<void> => {
    await postgres.pause()
    try {
      await work()
    } finally {
      await postgres.unpause()
    }
  }

  // The answer, or a failure of the test when the request is still waiting at the bound
  const answered = async (request: Promise<Answer>): Promise<Answer> => {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer within ${ANSWER_BOUND_MS} ms`)),
        ANSWER_BOUND_MS
      )
    })
    try {
      return await Promise.race([request, late])
    } finally {
      clearTimeout(timer)
    }
  }

  const getSession = (): Promise<Answer> =>
    gateway.call('GET', `/v1/sessions/${gateway.sessionId}`, undefined, ADMIN)

  const expectOutage = (answer: Answer): void => {
    expect(answer.statusCode).toBe(503)
    expect(answer.headers['retry-after']).toBe('5')
    expect(answer.json()).toMatchObject({ error: { code: 'DATABASE_UNAVAILABLE' } })
    expect(answer.body).not.toContain(LOOPBACK)
  }

  it('answers 503 DATABASE_UNAVAILABLE on open and on new connections, then recovers', async () => {
    // A connection is open and idle in the pool when the server freezes
    expect((await getSession()).statusCode).toBe(200)

    await frozen(async () => {
      expectOutage(await answered(getSession()))
      // More than the pool holds: some wait for a connection, some for a new one
      const burst = await Promise.all(Array.from({ length: 15 }, () => answered(getSession())))
      burst.forEach(expectOutage)
      expect((await answered(gateway.call('GET', '/ready'))).statusCode).toBe(503)
      expect((await answered(gateway.call('GET', '/health'))).statusCode).toBe(200)
    })

    // No slot of the pool was lost to the queries that were cut
    await eventually(async () => (await getSession()).statusCode === 200)
    const after = await Promise.all(Array.from({ length: 15 }, () => answered(getSession())))
    expect(after.map(answer => answer.statusCode)).toEqual(after.map(() => 200))
  }, 120_000)

  // The real errors of pg through the driver adapter (debt L196g): what a write that counts may do
  // after each rests on these shapes, which no fake can vouch for
  it('takes a query cut by the bound, or by a server that dies under it, as an unknown outcome', async () => {
    // Loaded here: the configuration is read when the application is first imported
    const { PrismaService } = await import('../../src/database/prisma.service.js')
    const errors = await import('../../src/database/db-errors.js')
    const prisma = gateway.app.get(PrismaService)
    const failureOf = (): Promise<unknown> =>
      prisma.$queryRaw`SELECT pg_sleep(30)::text`.then(
        () => undefined,
        (error: unknown) => error
      )
    const expectUnknownOutcome = (error: unknown): void => {
      expect(errors.isDatabaseUnavailable(error)).toBe(true)
      expect(errors.isRetrySafeDbError(error)).toBe(false)
    }

    expectUnknownOutcome(await failureOf())

    const cut = failureOf()
    // Long enough for the statement to be on the server, far from the bound
    await wait(QUERY_TIMEOUT_MS / 4)
    await postgres.kill()
    expectUnknownOutcome(await cut)
  }, 90_000)

  // A transaction cut half way: its ROLLBACK waits behind the stuck statement and is dropped unsent,
  // and the connection goes back to the pool still inside it. Every later write on it would report
  // success and never commit
  it('keeps no connection inside a transaction the bound cut', async () => {
    const { PrismaService } = await import('../../src/database/prisma.service.js')
    const prisma = gateway.app.get(PrismaService)

    const cut = await prisma
      .$transaction(
        async tx => {
          await tx.session.count()
          await postgres.pause()
          await tx.session.count()
        },
        { timeout: 30_000 }
      )
      .then(
        () => undefined,
        (error: unknown) => error
      )
    await postgres.unpause()
    expect(cut).toBeDefined()
    await wait(SETTLE_MS)

    // On any connection of the pool, a statement of its own starts when its transaction does
    const outside: boolean[] = []
    for (let i = 0; i < 12; i += 1) {
      const [row] = await prisma.$queryRaw<{ alone: boolean }[]>`
        SELECT transaction_timestamp() = statement_timestamp() AS alone`
      outside.push(row?.alone === true)
    }
    expect(outside).toEqual(outside.map(() => true))
    const [held] = await prisma.$queryRaw<{ open: number }[]>`
      SELECT count(*)::int AS open FROM pg_stat_activity WHERE state LIKE 'idle in transaction%'`
    expect(held?.open).toBe(0)
  }, 90_000)

  // A server that is slow or blocked, not frozen: nothing tells it that the gateway gave up, and the
  // statements it keeps would pile up, one pool after another, until it has no connection left
  it('leaves no statement waiting on a server that is only blocked', async () => {
    const { PrismaService } = await import('../../src/database/prisma.service.js')
    const prisma = gateway.app.get(PrismaService)
    const blocker = new Client({ connectionString: postgres.url })
    await blocker.connect()
    const waiting = async (): Promise<number> => {
      const found = await blocker.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND datname = current_database()`
      )
      return found.rows[0]?.count ?? -1
    }
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE')
      await expect(prisma.session.count()).rejects.toThrow('Query read timeout')
      await eventually(
        async () => {
          // The statistics of a transaction are a snapshot, taken again once it is dropped
          await blocker.query('SELECT pg_stat_clear_snapshot()')
          return (await waiting()) === 0
        },
        { what: 'the server to abandon the statement', timeoutMs: QUERY_TIMEOUT_MS * 3 }
      )
    } finally {
      await blocker.end()
    }
  }, 90_000)

  // No connection could be had: nothing was sent, so any write may be repeated
  it('takes a statement that never got a connection as safe to repeat', async () => {
    const { PrismaService } = await import('../../src/database/prisma.service.js')
    const errors = await import('../../src/database/db-errors.js')
    const prisma = gateway.app.get(PrismaService)

    await frozen(async () => {
      // The open connections are used up (and destroyed) first: what follows needs new ones
      await Promise.allSettled(Array.from({ length: 12 }, () => prisma.session.count()))
      const failures = await Promise.all(
        Array.from({ length: 12 }, () =>
          prisma.session.count().then(
            () => undefined,
            (error: unknown) => error
          )
        )
      )
      for (const failure of failures) {
        expect(errors.isDatabaseUnavailable(failure)).toBe(true)
        expect(errors.isRetrySafeDbError(failure)).toBe(true)
      }
    })
  }, 90_000)

  const emit = (id: string, body = `text of ${id}`, chatId = CHAT): void => {
    gateway.client().emit({
      event: 'message',
      data: buildMessageDto({
        id,
        chatId,
        from: chatId,
        fromMe: false,
        body,
        sentAt: new Date().toISOString(),
        receivedAt: new Date().toISOString()
      })
    })
  }
  const handled = (): string[] => receiver.handled.map(item => (item.data as { id: string }).id)
  const sentTimes = (body: string): number =>
    gateway
      .client()
      .callsOf('sendMessage')
      .filter(sent => JSON.stringify(sent.args).includes(body)).length

  it('delivers an event that arrives during the freeze once, with no dead letter', async () => {
    const before = `before-${randomUUID()}`
    emit(before)
    await eventually(() => handled().includes(before), { what: 'the first event to be delivered' })

    const during = `during-${randomUUID()}`
    await frozen(async () => {
      emit(during)
      await wait(OUTAGE_MS)
      expect(handled()).not.toContain(during)
    })

    await eventually(() => handled().includes(during), { what: 'the event after the freeze' })
    await wait(SETTLE_MS)
    expect(handled().filter(id => id === during)).toHaveLength(1)
    const failed = await gateway.call('GET', `/v1/webhooks/${webhookId}/deliveries?status=failed`)
    expect(failed.json<{ items: unknown[] }>().items).toEqual([])
  }, 120_000)

  const queueSend = (body: string, to = PEER): Promise<Answer> =>
    gateway.call('POST', `/v1/sessions/${gateway.sessionId}/messages?wait=false`, {
      to,
      type: 'text',
      body
    })

  it('holds a send that waits for its turn during the freeze, and sends it once after', async () => {
    const first = `first-${randomUUID()}`
    const held = `held-${randomUUID()}`
    expect((await gateway.send(first)).statusCode).toBe(201)
    expect((await queueSend(held)).statusCode).toBe(202)

    await frozen(async () => {
      await wait(OUTAGE_MS)
      expect(sentTimes(held)).toBe(0)
    })

    await eventually(() => sentTimes(held) > 0, { what: 'the held send to leave' })
    await wait(CHAT_INTERVAL_MS + SETTLE_MS)
    expect(sentTimes(held)).toBe(1)
  }, 120_000)

  it('sends once when a keyed request cut by the freeze is repeated after it', async () => {
    const body = `keyed-${randomUUID()}`
    const key = randomUUID()
    await wait(CHAT_INTERVAL_MS)

    await frozen(async () => {
      const cut = await answered(gateway.send(body, key))
      expect(cut.statusCode).toBe(503)
      expect(sentTimes(body)).toBe(0)
    })

    await eventually(async () => (await getSession()).statusCode === 200)
    await eventually(async () => (await gateway.send(body, key)).statusCode === 201, {
      what: 'the repeat to be sent'
    })
    await wait(SETTLE_MS)
    expect(sentTimes(body)).toBe(1)
  }, 150_000)

  // Debt (f) of ADR 0038: the claim of the key is cut by the bound while its INSERT is still waiting
  // on the server, and commits after the client gave up. The request answered 503 and no job was ever
  // queued, but the key exists: a repeat must not send, and once the claim is taken for lost it
  // answers UNKNOWN_OUTCOME
  it('never sends for a keyed request whose claim commits after the bound cut it', async () => {
    // Loaded here: the configuration is read when the application is first imported
    const { STALE_PENDING_MS } = await import('../../src/services/idempotent-send.service.js')
    const body = `late-claim-${randomUUID()}`
    const key = randomUUID()
    await wait(CHAT_INTERVAL_MS)
    const blocker = new Client({ connectionString: postgres.url })
    await blocker.connect()
    try {
      await blocker.query('BEGIN')
      // Readers are let through, so the lookup before the claim answers and the INSERT is what waits
      await blocker.query('LOCK TABLE idempotency_keys IN SHARE MODE')
      const cut = await answered(gateway.send(body, key))
      expect(cut.statusCode).toBe(503)
      // Still inside the server's own limit (twice the bound): the statement is waiting for the lock
      await blocker.query('ROLLBACK')
    } finally {
      await blocker.end()
    }

    const checker = new Client({ connectionString: postgres.url })
    await checker.connect()
    try {
      await eventually(
        async () => {
          const found = await checker.query<{ status: string }>(
            'SELECT status FROM idempotency_keys WHERE key = $1',
            [key]
          )
          return found.rows[0]?.status === 'pending'
        },
        { what: 'the claim to commit after the client gave up' }
      )

      // Inside the window the key is in progress: the repeat sends nothing
      const repeat = await answered(gateway.send(body, key))
      expect(repeat.statusCode).toBe(202)
      expect(sentTimes(body)).toBe(0)

      // Taken for lost: the job never existed, so the answer is an unknown outcome and still no send
      await checker.query(
        `UPDATE idempotency_keys SET "createdAt" = now() - ($2 * interval '1 millisecond') WHERE key = $1`,
        [key, STALE_PENDING_MS + 60_000]
      )
      const lost = await answered(gateway.send(body, key))
      expect(JSON.stringify(lost.json())).toContain('UNKNOWN_OUTCOME')
      await wait(SETTLE_MS)
      expect(sentTimes(body)).toBe(0)
    } finally {
      await checker.end()
    }
  }, 150_000)

  it('never sends to a contact who asked to stop during the freeze', async () => {
    const peer = '5215500000002'
    const chatId = `${peer}@c.us`
    const path = `/v1/sessions/${gateway.sessionId}`
    const queued = `optout-${randomUUID()}`
    expect(
      (await gateway.call('PUT', `${path}/send-policy`, { optOutKeywords: ['stop'] })).statusCode
    ).toBe(200)
    expect((await queueSend(`start-${randomUUID()}`, peer)).statusCode).toBe(202)
    expect((await queueSend(queued, peer)).statusCode).toBe(202)

    await frozen(async () => {
      emit(`stop-${randomUUID()}`, 'STOP', chatId)
      await wait(OUTAGE_MS)
      expect(sentTimes(queued)).toBe(0)
    })

    await eventually(
      async () => (await gateway.call('GET', `${path}/suppressions`)).body.includes(chatId),
      { what: 'the contact on the suppression list' }
    )
    await wait(OUTAGE_MS)
    expect(sentTimes(queued)).toBe(0)
  }, 150_000)
})
