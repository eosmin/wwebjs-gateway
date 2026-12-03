import type { MessageDto } from '../../src/types/dto.js'
import type { EventEnvelope } from '../../src/types/events.js'
import { type ChaosGateway, bootGateway } from '../helpers/chaos-app.js'
import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'
import { buildMessageDto } from '../helpers/fake-whatsapp-client.js'

// Not the number of the fake client itself (FAKE_SELF_ID)
const CHAT = '5215500000011@c.us'
const OTHER_CHAT = '5215500000012@c.us'

// A message the sender wrote `writtenAgoS` seconds before it reached the gateway
function incoming(id: string, writtenAgoS: number, chatId = CHAT): MessageDto {
  return buildMessageDto({
    id,
    chatId,
    from: chatId,
    fromMe: false,
    body: `text of ${id}`,
    sentAt: new Date(Date.now() - writtenAgoS * 1000).toISOString(),
    receivedAt: new Date().toISOString()
  })
}

// Steps 10.6 and 10.7 (TDD §6.4): what a reconnect and a burst do to the stream a consumer sees,
// through the whole application (real Postgres and Redis, the fake client in place of Chromium).
// The order buffer is held for a window, so the suite runs it narrow: the specs wait for events, never
// for a fixed time.
describe('inbound event stream across reconnects and bursts (chaos)', () => {
  let postgres: ChaosContainer
  let redis: ChaosContainer
  let gateway: ChaosGateway | undefined
  const stream: EventEnvelope[] = []

  const running = (): ChaosGateway => {
    if (gateway === undefined) throw new Error('the gateway did not boot')
    return gateway
  }
  const messageIds = (chatId = CHAT): string[] =>
    stream
      .filter(envelope => envelope.event === 'message' && envelope.data.chatId === chatId)
      .map(envelope => (envelope.event === 'message' ? envelope.data.id : ''))
  // The envelopes a consumer orders by: the seq line of the message events, with nothing else of the
  // session (a status event of a restart) between them
  const seqsOfMessages = (): number[] =>
    stream
      .filter(e => ['message', 'message_batch', 'message_ack'].includes(e.event))
      .map(e => e.seq)
  const consecutive = (seqs: number[]): number[] => seqs.map((_, index) => (seqs[0] ?? 0) + index)
  const idsOf = (event: EventEnvelope['event']): number =>
    stream.filter(envelope => envelope.event === event).length

  // The gateway restarts the session: a new client, as after a reconnect, that is `ready`
  async function reconnect(): Promise<void> {
    const { call, sessionId, client } = running()
    const before = client()
    expect((await call('POST', `/v1/sessions/${sessionId}/restart`)).statusCode).toBe(200)
    await eventually(() => client() !== before, { what: 'a new client after the restart' })
    client().emit({ event: 'ready', data: {} })
  }

  beforeAll(async () => {
    postgres = await startPostgres()
    redis = await startRedis()
    gateway = await bootGateway(
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url },
      {
        // A window wide enough for the Postgres and Redis round trips between the messages of a burst:
        // one that outlasts it would split the burst in two buffers on a loaded runner. The max hold
        // runs from the first message, so it covers the intake of a whole burst, one message at a time
        INBOUND_ORDER_WINDOW_MS: '1500',
        INBOUND_ORDER_MAX_HOLD_MS: '20000',
        RECONCILE_ON_READY: 'false'
      }
    )
    // Imported after the boot: they reach the configuration module, which reads the environment once
    const { EventBusService } = await import('../../src/whatsapp/event-bus.service.js')
    running()
      .app.get(EventBusService)
      .subscribe('*', envelope => {
        if (envelope.sessionId === running().sessionId) stream.push(envelope)
      })
  }, 180_000)

  afterAll(async () => {
    await gateway?.close().catch(() => undefined)
    await removeChaosContainers()
  }, 60_000)

  beforeEach(() => {
    stream.length = 0
  })

  it('publishes a message once when the new client after a reconnect emits it again', async () => {
    const { client } = running()
    client().emit({ event: 'message', data: incoming('live', 0) })
    await eventually(() => messageIds().length === 1, { what: 'the first delivery' })
    const seqBefore = Math.max(...seqsOfMessages())

    await reconnect()
    // WhatsApp Web hands the same message again, and a new one right behind it
    client().emit({ event: 'message', data: incoming('live', 0) })
    client().emit({ event: 'message', data: incoming('after', 0) })
    await eventually(() => messageIds().includes('after'), {
      what: 'the message after the reconnect'
    })

    expect(messageIds()).toEqual(['live', 'after'])
    // The duplicate took no seq: the whole line of the session, the status events of the restart
    // included, has no hole
    const seqs = stream.map(envelope => envelope.seq)
    expect(seqs).toEqual(consecutive(seqs))
    expect(Math.max(...seqs)).toBeGreaterThan(seqBefore)
  }, 60_000)

  it('drops, by the Redis claim, a late message that comes again while held and after it went out', async () => {
    const { client, app, sessionId } = running()
    client().emit({ event: 'message', data: incoming('held', 30) })
    // The copy reaches the pipeline while the first one still waits in the buffer
    client().emit({ event: 'message', data: incoming('held', 30) })
    await eventually(() => messageIds().includes('held'), { what: 'the held message to go out' })

    // Without its stored row, only the claim in Redis is left to stop the next copy
    const { PrismaService } = await import('../../src/database/prisma.service.js')
    const removed = await app
      .get(PrismaService)
      .storedMessage.deleteMany({ where: { sessionId, id: 'held' } })
    expect(removed.count).toBe(1)

    await reconnect()
    client().emit({ event: 'message', data: incoming('held', 30) })
    client().emit({ event: 'message', data: incoming('marker', 0) })
    await eventually(() => messageIds().includes('marker'), { what: 'the marker' })

    expect(messageIds().filter(id => id === 'held')).toHaveLength(1)
  }, 60_000)

  it('drops the copy by the stored row when Redis lost its dedupe keys before the reconnect', async () => {
    const { client, app, sessionId } = running()
    client().emit({ event: 'message', data: incoming('forgotten', 0) })
    await eventually(() => messageIds().includes('forgotten'), { what: 'the first delivery' })

    const { RedisService } = await import('../../src/infra/redis/redis.service.js')
    const { client: redisClient } = app.get(RedisService)
    // The key must have been there, or this case would prove nothing about the stored row
    expect(await redisClient.del(`dedupe:${sessionId}:message:forgotten`)).toBe(1)
    await reconnect()
    client().emit({ event: 'message', data: incoming('forgotten', 0) })
    client().emit({ event: 'message', data: incoming('second-marker', 0) })
    await eventually(() => messageIds().includes('second-marker'), { what: 'the marker' })

    expect(messageIds().filter(id => id === 'forgotten')).toHaveLength(1)
  }, 60_000)

  it('counts a repeated ack once and still lets a new ack through', async () => {
    const { client } = running()
    const message = incoming('acked', 0)
    client().emit({ event: 'message', data: message })
    await eventually(() => messageIds().includes('acked'))

    const ack = (value: number): void =>
      client().emit({
        event: 'message_ack',
        data: { message: { ...message, ack: value }, ack: value }
      })
    ack(2)
    await eventually(() => idsOf('message_ack') === 1, { what: 'the ack 2' })

    await reconnect()
    // WhatsApp Web hands the ack again, then a new one
    ack(2)
    ack(3)
    await eventually(() => stream.some(e => e.event === 'message_ack' && e.data.ack === 3), {
      what: 'the ack 3'
    })

    expect(stream.flatMap(e => (e.event === 'message_ack' ? [e.data.ack] : []))).toEqual([2, 3])
  }, 60_000)

  it('emits a shuffled burst in sentAt order, with consecutive seq and one message_batch', async () => {
    const { client } = running()
    // Written 20, 19, ..., 1 seconds ago (the ids say the order they were written), arriving shuffled
    const written = Array.from({ length: 20 }, (_, index) => `m${String(index).padStart(2, '0')}`)
    const shuffled = [7, 19, 0, 12, 3, 15, 9, 1, 18, 5, 11, 2, 16, 8, 14, 4, 17, 6, 13, 10]
    for (const index of shuffled) {
      client().emit({ event: 'message', data: incoming(written[index] ?? '', 20 - index) })
    }
    await eventually(() => idsOf('message_batch') === 1, { what: 'the batch of the burst' })

    expect(messageIds()).toEqual(written)
    const seqs = seqsOfMessages()
    expect(seqs).toEqual(consecutive(seqs))
    const batch = stream.find(envelope => envelope.event === 'message_batch')
    expect(batch?.seq).toBe(seqs[seqs.length - 1])
    expect(batch?.event === 'message_batch' ? batch.data.messages.map(m => m.id) : []).toEqual(
      written
    )
  }, 60_000)

  it('orders the messages of one second by the order WhatsApp Web shows the chat', async () => {
    const { client } = running()
    const sameSecond = new Date(Date.now() - 30_000).toISOString()
    const message = (id: string): MessageDto => ({ ...incoming(id, 30), sentAt: sameSecond })
    // WhatsApp Web shows t2, t1, t3 in this chat
    client().script('fetchMessages', () => [message('t2'), message('t1'), message('t3')])
    try {
      client().emit({ event: 'message', data: message('t1') })
      client().emit({ event: 'message', data: message('t3') })
      client().emit({ event: 'message', data: message('t2') })
      // The batch too: one published after this case ended would be counted by the next one
      await eventually(() => messageIds().length === 3 && idsOf('message_batch') === 1, {
        what: 'the burst and its batch'
      })
    } finally {
      client().unscript('fetchMessages')
    }

    expect(messageIds()).toEqual(['t2', 't1', 't3'])
  }, 60_000)

  it('keeps two chats apart: each burst is sorted on its own with one shared seq line', async () => {
    const { client } = running()
    client().emit({ event: 'message', data: incoming('b2', 10, OTHER_CHAT) })
    client().emit({ event: 'message', data: incoming('a2', 10) })
    client().emit({ event: 'message', data: incoming('b1', 20, OTHER_CHAT) })
    client().emit({ event: 'message', data: incoming('a1', 20) })
    await eventually(() => idsOf('message_batch') === 2, { what: 'both batches' })

    expect(messageIds()).toEqual(['a1', 'a2'])
    expect(messageIds(OTHER_CHAT)).toEqual(['b1', 'b2'])
    const seqs = seqsOfMessages()
    expect(seqs).toEqual(consecutive(seqs))
  }, 60_000)
})
