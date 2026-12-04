import { type Socket, io } from 'socket.io-client'

import { ADMIN, PEER } from '../helpers/chaos-app.js'
import { GatewayProcess } from '../helpers/chaos-process.js'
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
  const receivers: WebhookReceiver[] = []
  const sockets: Socket[] = []

  const boot = async (extraEnv: Record<string, string> = {}): Promise<GatewayProcess> => {
    const gateway = await GatewayProcess.start(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      extraEnv
    )
    processes.push(gateway)
    return gateway
  }

  // A real consumer of the gateway: the bus is not enough to prove a delivery reaches a webhook
  const subscribe = async (
    gateway: GatewayProcess,
    sessionId: string,
    event: 'message' | 'message_sent' = 'message'
  ): Promise<WebhookReceiver> => {
    const receiver = new WebhookReceiver({ secret: 'pending', ordered: false })
    receivers.push(receiver)
    const address = await receiver.start()
    const created = await gateway.request('POST', '/v1/webhooks', {
      url: `${address}/hook`,
      sessionId,
      events: [event]
    })
    expect(created.status).toBe(201)
    receiver.secret = (created.body as { secret: string }).secret
    return receiver
  }

  beforeAll(async () => {
    postgres = await startPostgres()
    redis = await startRedis()
  }, 180_000)

  afterAll(async () => {
    for (const socket of sockets) socket.close()
    await Promise.all(processes.map(gateway => gateway.dispose()))
    await Promise.all(receivers.map(receiver => receiver.stop()))
    await removeChaosContainers()
  }, 60_000)

  it('publishes, sorted, what an order buffer holds, and exits 0 inside the hard exit', async () => {
    // A window so wide that only the shutdown can release the buffer
    const gateway = await boot({
      INBOUND_ORDER_WINDOW_MS: '600000',
      INBOUND_ORDER_MAX_HOLD_MS: '600000',
      WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1'
    })
    const sessionId = await gateway.openSession()
    const receiver = await subscribe(gateway, sessionId)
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
    const next = await boot({
      INBOUND_ORDER_WINDOW_MS: '200',
      INBOUND_ORDER_MAX_HOLD_MS: '1000',
      WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1'
    })
    expect(await next.unemitted(sessionId)).toEqual([])

    // The webhook has all three, none lost: the delivery queued at the shutdown went out before the
    // exit or goes out when the next process starts (at least once, so a repeat is allowed)
    await eventually(
      () =>
        ['first', 'second', 'third'].every(id =>
          receiver.handled.some(received => (received.data as { id?: string }).id === id)
        ),
      { what: 'the webhook to receive the three messages', timeoutMs: 60_000 }
    )
    const bySeq = [...receiver.handled].sort((a, b) => a.seq - b.seq)
    const firstOfEach = [...new Set(bySeq.map(received => (received.data as { id: string }).id))]
    expect(firstOfEach).toEqual(['first', 'second', 'third'])
  }, 240_000)

  it('turns /ready false and waits for the send in flight before it exits', async () => {
    const gateway = await boot({ WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1' })
    const sessionId = await gateway.openSession()
    const receiver = await subscribe(gateway, sessionId, 'message_sent')
    await gateway.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    // A socket consumer too: it must get the result of the drained send before the exit
    const socket = io(`http://127.0.0.1:${gateway.port}`, {
      auth: { apiKey: ADMIN['x-api-key'] },
      transports: ['websocket'],
      reconnection: false
    })
    sockets.push(socket)
    const pushed: string[] = []
    socket.on('wa:event', (envelope: { event: string }) => pushed.push(envelope.event))
    await socket.timeout(5000).emitWithAck('subscribe', { sessionId })
    await gateway.command({ cmd: 'hold-sends', sessionId })
    // Not waited for by the caller: the result of this send reaches the consumers only as an event
    const accepted = await gateway.request(
      'POST',
      `/v1/sessions/${sessionId}/messages?wait=false`,
      {
        to: PEER,
        type: 'text',
        body: 'in flight'
      }
    )
    expect(accepted.status).toBe(202)
    await gateway.untilSeen('send-started')

    const exiting = gateway.terminate()
    // /ready turns 503 at once; the HTTP server is still open while the send is drained
    await eventually(
      async () => (await gateway.request('GET', '/ready', undefined, {})).status === 503,
      {
        what: '/ready to turn 503'
      }
    )
    // The send is held: the process is still draining it
    expect(gateway.hasExited()).toBe(false)
    // No new work, over HTTP or over the socket, while the connections of the consumers stay open
    const refused = await gateway.send(sessionId, 'too late')
    expect(refused).toMatchObject({ status: 503, body: { error: { code: 'SHUTTING_DOWN' } } })
    const command = (await socket
      .timeout(5000)
      .emitWithAck('command', { op: 'session.get', sessionId, params: {} })) as unknown
    expect(command).toMatchObject({ ok: false, error: { code: 'SHUTTING_DOWN' } })
    // A message that arrives after the flush, and what happens to it, wait for the next process
    const kept = late('kept', 0)
    await gateway.emitWhenPresent(sessionId, kept)
    await gateway.emitWhenPresent(sessionId, {
      event: 'message_reaction',
      data: {
        id: 'reaction-1',
        orphan: 0,
        read: false,
        msgId: 'kept',
        senderId: CHAT,
        reaction: '+'
      }
    })
    await gateway.untilUnemitted(sessionId, 1)

    await gateway.command({ cmd: 'release-sends' })
    const exit = await exiting

    expect(exit.code).toBe(0)
    expect(exit.tookMs).toBeLessThan(HARD_EXIT_MS)
    expect(pushed).toContain('message_sent')
    expect(gateway.messageIds(sessionId)).toEqual([])
    expect(gateway.events.map(event => event.event)).not.toContain('message_reaction')
    // The result of the drained send reaches the webhook: before the exit, or from the delivery
    // queue when the next process starts
    const next = await boot({ WEBHOOK_PRIVATE_HOST_ALLOWLIST: '127.0.0.1' })
    await eventually(() => receiver.handled.some(received => received.event === 'message_sent'), {
      what: 'the webhook to receive message_sent',
      timeoutMs: 60_000
    })
    await next.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    const names = (): string[] =>
      next.events.filter(event => event.sessionId === sessionId).map(event => event.event)
    await eventually(() => names().includes('message_reaction'), {
      what: 'the reaction to follow its message',
      timeoutMs: 60_000
    })
    expect(names().filter(name => name.startsWith('message') && name !== 'message_sent')).toEqual([
      'message',
      'message_reaction'
    ])
  }, 240_000)
})
