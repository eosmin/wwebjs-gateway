import { GatewayProcess } from '../helpers/chaos-process.js'
import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'
import { buildMessageDto } from '../helpers/fake-whatsapp-client.js'

const CHAT = '5215500000001@c.us'

// A message the sender wrote `writtenAgoS` seconds before it reached the gateway: late, so the order
// buffer holds it
function late(id: string, writtenAgoS: number): { event: 'message'; data: unknown } {
  return {
    event: 'message',
    data: buildMessageDto({
      id,
      chatId: CHAT,
      from: CHAT,
      fromMe: false,
      body: `text of ${id}`,
      sentAt: new Date(Date.now() - writtenAgoS * 1000).toISOString(),
      receivedAt: new Date().toISOString()
    })
  }
}

// Step 10.8 (TDD §6.4, §6.14): a gateway killed while its order buffer holds messages (SIGKILL: no
// hook runs, nothing flushes) loses none of them. They were stored with `emittedAt` null before they
// were held, so the next process feeds them back on the session's `ready` and publishes each once,
// sorted by `sentAt`. The gateway is a real process on the fake client, against real Postgres and Redis.
describe('crash while an order buffer holds messages (chaos)', () => {
  let postgres: ChaosContainer
  let redis: ChaosContainer
  const processes: GatewayProcess[] = []

  const urls = (): { DATABASE_URL: string; REDIS_URL: string } => ({
    DATABASE_URL: postgres.url,
    REDIS_URL: redis.url
  })
  const boot = async (extraEnv: Record<string, string>): Promise<GatewayProcess> => {
    const gateway = await GatewayProcess.start(urls(), extraEnv)
    processes.push(gateway)
    return gateway
  }

  beforeAll(async () => {
    postgres = await startPostgres()
    redis = await startRedis()
  }, 180_000)

  afterAll(async () => {
    await Promise.all(processes.map(gateway => gateway.dispose()))
    await removeChaosContainers()
  }, 60_000)

  it('publishes in sentAt order, once, what a killed process held', async () => {
    // A window so wide that the buffer is still holding when the process is killed
    const crashed = await boot({
      INBOUND_ORDER_WINDOW_MS: '600000',
      INBOUND_ORDER_MAX_HOLD_MS: '600000'
    })
    const sessionId = await crashed.openSession()
    await crashed.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await crashed.emitWhenPresent(sessionId, late('third', 10))
    await crashed.emitWhenPresent(sessionId, late('first', 30))
    await crashed.emitWhenPresent(sessionId, late('second', 20))
    // Stored, and held: not published
    await crashed.untilUnemitted(sessionId, 3)
    expect(crashed.messageIds(sessionId)).toEqual([])

    const exit = await crashed.kill()
    expect(exit.signal).toBe('SIGKILL')
    expect(crashed.messageIds(sessionId)).toEqual([])

    // The same databases, a new process: the restore starts the session again
    const restarted = await boot({
      INBOUND_ORDER_WINDOW_MS: '200',
      INBOUND_ORDER_MAX_HOLD_MS: '1000'
    })
    await restarted.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await restarted.untilPublished(3, sessionId)

    expect(restarted.messageIds(sessionId)).toEqual(['first', 'second', 'third'])
    const seqs = restarted.events.filter(event => event.sessionId === sessionId).map(e => e.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(seqs.length)
    await restarted.untilUnemitted(sessionId, 0)
  }, 240_000)

  it('does not publish them a second time at the next start', async () => {
    const first = await boot({
      INBOUND_ORDER_WINDOW_MS: '600000',
      INBOUND_ORDER_MAX_HOLD_MS: '600000'
    })
    const sessionId = await first.openSession()
    await first.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await first.emitWhenPresent(sessionId, late('only', 10))
    await first.untilUnemitted(sessionId, 1)
    await first.kill()

    const second = await boot({ INBOUND_ORDER_WINDOW_MS: '200', INBOUND_ORDER_MAX_HOLD_MS: '1000' })
    await second.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await second.untilPublished(1, sessionId)
    await second.untilUnemitted(sessionId, 0)
    await second.terminate()

    // A third process finds nothing to feed back: the row is marked as emitted
    const third = await boot({ INBOUND_ORDER_WINDOW_MS: '200', INBOUND_ORDER_MAX_HOLD_MS: '1000' })
    await third.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    expect(await third.unemitted(sessionId)).toEqual([])
    // A late message of the same chat goes out after whatever `ready` fed back: only it did
    await third.emitWhenPresent(sessionId, late('sentinel', 5))
    await third.untilPublished(1, sessionId)
    expect(third.messageIds(sessionId)).toEqual(['sentinel'])
  }, 240_000)

  it('recovers on `ready` what arrived while it was down, and repeats nothing it held', async () => {
    const crashed = await boot({
      INBOUND_ORDER_WINDOW_MS: '600000',
      INBOUND_ORDER_MAX_HOLD_MS: '600000'
    })
    const sessionId = await crashed.openSession()
    await crashed.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    const held = late('held', 30)
    await crashed.emitWhenPresent(sessionId, held)
    await crashed.untilUnemitted(sessionId, 1)
    await crashed.kill()
    // Written while no process ran: only the history of WhatsApp has it
    const missed = late('missed', 20)

    const restarted = await boot({
      INBOUND_ORDER_WINDOW_MS: '200',
      INBOUND_ORDER_MAX_HOLD_MS: '1000'
    })
    await restarted.historyWhenPresent(sessionId, CHAT, [held.data, missed.data])
    await restarted.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await restarted.untilPublished(2, sessionId)
    await restarted.untilUnemitted(sessionId, 0)

    expect(restarted.messageIds(sessionId).sort()).toEqual(['held', 'missed'])
  }, 240_000)
})

// Step 10.5, with the whole gateway: it is killed while a send is in flight, so the job stays in Redis
// with its dispatch mark and nobody recorded how it ended. The next process must not send it again.
describe('crash while a send is in flight (chaos)', () => {
  let postgres: ChaosContainer
  let redis: ChaosContainer
  const processes: GatewayProcess[] = []

  const boot = async (): Promise<GatewayProcess> => {
    const gateway = await GatewayProcess.start({
      DATABASE_URL: postgres.url,
      REDIS_URL: redis.url
    })
    processes.push(gateway)
    return gateway
  }

  beforeAll(async () => {
    postgres = await startPostgres()
    redis = await startRedis()
  }, 180_000)

  afterAll(async () => {
    await Promise.all(processes.map(gateway => gateway.dispose()))
    await removeChaosContainers()
  }, 60_000)

  it('ends the marked job as UNKNOWN_OUTCOME after the restart, without a second dispatch', async () => {
    const crashed = await boot()
    const sessionId = await crashed.openSession()
    await crashed.command({ cmd: 'hold-sends', sessionId })
    // Never answered: the process dies with it. An answer before the dispatch says why there was none
    const lost = crashed.send(sessionId, 'in flight', 'killed-send').then(
      answer => `answered ${answer.status} ${JSON.stringify(answer.body)}`,
      () => 'cut off'
    )
    const dispatched = crashed.untilSeen('send-started').then(() => 'dispatched')
    expect(await Promise.race([dispatched, lost])).toBe('dispatched')
    expect((await crashed.kill()).signal).toBe('SIGKILL')
    expect(await lost).toBe('cut off')

    const restarted = await boot()
    await restarted.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    // BullMQ takes the job back once its lock expired; until then the key answers that it is queued
    let answer: { status: number; body: unknown } | undefined
    await eventually(
      async () => {
        answer = await restarted.send(sessionId, 'in flight', 'killed-send')
        // 202: still queued. Any other answer is how it ended, and is judged below
        return answer.status !== 202
      },
      { what: 'the job of the killed process to end', timeoutMs: 150_000, everyMs: 5_000 }
    )

    expect(answer?.status).toBe(502)
    expect(answer?.body).toMatchObject({ error: { code: 'UNKNOWN_OUTCOME' } })
    // A later message goes out: the lane moved on, and it is the only send this process ever made
    expect((await restarted.send(sessionId, 'after')).status).toBe(201)
    expect(await restarted.command({ cmd: 'send-count', sessionId })).toBe(1)
  }, 240_000)
})
