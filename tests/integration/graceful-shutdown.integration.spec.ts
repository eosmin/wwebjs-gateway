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
// HARD_EXIT_MS: the supervisor's limit for a stop
const HARD_EXIT_MS = 30_000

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

// Step 10.9 (TDD §6.14): SIGTERM makes the gateway turn /ready false, publish what its order buffers
// hold, finish the send in flight, destroy the sessions without logging out and exit 0 before the
// hard-exit timer. The gateway is a real process on the fake client; the signal is a real SIGTERM.
describe('graceful shutdown (chaos)', () => {
  let postgres: ChaosContainer
  let redis: ChaosContainer
  const processes: GatewayProcess[] = []

  const boot = async (extraEnv: Record<string, string> = {}): Promise<GatewayProcess> => {
    const gateway = await GatewayProcess.start(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      extraEnv
    )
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

  it('publishes, sorted, what an order buffer holds, and exits 0 inside the hard exit', async () => {
    // A window so wide that only the shutdown can release the buffer
    const gateway = await boot({
      INBOUND_ORDER_WINDOW_MS: '600000',
      INBOUND_ORDER_MAX_HOLD_MS: '600000'
    })
    const sessionId = await gateway.openSession()
    await gateway.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await gateway.emitWhenPresent(sessionId, late('third', 10))
    await gateway.emitWhenPresent(sessionId, late('first', 30))
    await gateway.emitWhenPresent(sessionId, late('second', 20))
    await gateway.untilUnemitted(sessionId, 3)
    expect(gateway.messageIds(sessionId)).toEqual([])

    const exit = await gateway.terminate()

    expect(exit.code).toBe(0)
    expect(exit.tookMs).toBeLessThan(HARD_EXIT_MS)
    expect(gateway.messageIds(sessionId)).toEqual(['first', 'second', 'third'])
    const seqs = gateway.events.filter(event => event.sessionId === sessionId).map(e => e.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))

    // Nothing is left for the next process to publish a second time
    const next = await boot({ INBOUND_ORDER_WINDOW_MS: '200', INBOUND_ORDER_MAX_HOLD_MS: '1000' })
    expect(await next.unemitted(sessionId)).toEqual([])
  }, 240_000)

  it('turns /ready false and waits for the send in flight before it exits', async () => {
    const gateway = await boot()
    const sessionId = await gateway.openSession()
    await gateway.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await gateway.command({ cmd: 'hold-sends', sessionId })
    // The request may answer when the send ends or at once: it is not awaited
    const sending = gateway.send(sessionId, 'in flight', 'drain-key').catch(() => undefined)
    await gateway.untilSeen('send-started')

    const exiting = gateway.terminate()
    // The process answers /ready 503, or no longer accepts the connection, once it is stopping
    await eventually(async () => {
      try {
        return (await gateway.request('GET', '/ready', undefined, {})).status === 503
      } catch {
        return true
      }
    })
    // The send is held: the process is still draining it
    expect(gateway.hasExited()).toBe(false)

    await gateway.command({ cmd: 'release-sends' })
    const exit = await exiting
    await sending

    expect(exit.code).toBe(0)
    expect(exit.tookMs).toBeLessThan(HARD_EXIT_MS)
    expect(
      gateway.events.some(event => event.sessionId === sessionId && event.event === 'message_sent')
    ).toBe(true)
  }, 240_000)
})
