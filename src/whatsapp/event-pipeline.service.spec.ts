import { Logger } from '@nestjs/common'

import { TEST_ENV } from '../../tests/helpers/env.js'
import { FakeWhatsAppClient, buildMessageDto } from '../../tests/helpers/fake-whatsapp-client.js'
import { parseEnv } from '../config/env.schema.js'
import type { MessagesRepository } from '../database/repositories/messages.repository.js'
import type { SessionsRepository } from '../database/repositories/sessions.repository.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import type { RedisService } from '../infra/redis/redis.service.js'
import type { EventEnvelope } from '../types/events.js'

import { EventBusService } from './event-bus.service.js'
import { EventPipelineService, type IncomingPolicyHook } from './event-pipeline.service.js'
import { SessionEventPipeline } from './event-pipeline.session.js'

const SESSION = 'support-line'
const NOW = new Date('2026-10-27T12:00:00.000Z')

interface Built {
  service: EventPipelineService
  bus: EventBusService
  published: EventEnvelope[]
  redis: { status: string; incr: jest.Mock; set: jest.Mock; del: jest.Mock; lrange: jest.Mock }
  messages: Record<
    | 'upsert'
    | 'claimEvent'
    | 'updateAck'
    | 'markEmitted'
    | 'listUnemitted'
    | 'listUnemittedChats'
    | 'findById'
    | 'markPolicyHandled'
    | 'listPolicyPending',
    jest.Mock
  >
  sessions: Record<'findById' | 'update' | 'raiseSeqHighWater', jest.Mock>
}

function build(env: Record<string, string> = {}): Built {
  const bus = new EventBusService()
  const published: EventEnvelope[] = []
  bus.subscribe('*', envelope => {
    published.push(envelope)
  })
  let seq = 0
  const redis = {
    status: 'ready',
    incr: jest.fn(() => Promise.resolve(++seq)),
    set: jest.fn(() => Promise.resolve('OK')),
    del: jest.fn(() => Promise.resolve(1)),
    lrange: jest.fn(() => Promise.resolve([]))
  }
  const messages = {
    upsert: jest.fn(() => Promise.resolve({})),
    claimEvent: jest.fn(() => Promise.resolve(true)),
    updateAck: jest.fn(() => Promise.resolve(true)),
    markEmitted: jest.fn(() => Promise.resolve(1)),
    listUnemitted: jest.fn(() => Promise.resolve([])),
    listUnemittedChats: jest.fn(() => Promise.resolve([])),
    findById: jest.fn(() => Promise.resolve(null)),
    markPolicyHandled: jest.fn(() => Promise.resolve(1)),
    listPolicyPending: jest.fn(() => Promise.resolve([]))
  }
  const sessions = {
    findById: jest.fn(() => Promise.resolve({ seqHighWater: 0n })),
    update: jest.fn(() => Promise.resolve({})),
    raiseSeqHighWater: jest.fn(() => Promise.resolve())
  }
  const service = new EventPipelineService(
    parseEnv({ ...TEST_ENV, ...env }),
    { client: redis } as unknown as RedisService,
    messages as unknown as MessagesRepository,
    sessions as unknown as SessionsRepository,
    bus,
    new MetricsService()
  )
  return { service, bus, published, redis, messages, sessions }
}

const flush = (): Promise<void> => jest.advanceTimersByTimeAsync(0)

let errorLog: jest.SpyInstance

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation()
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

const policyOf = (handle: IncomingPolicyHook['handle']) => ({
  handle,
  hold: jest.fn(() => Promise.resolve(undefined)),
  settle: jest.fn(() => Promise.resolve())
})

describe('EventPipelineService', () => {
  it('runs the events of a client through the pipeline to the bus', async () => {
    const { service, published, redis, messages } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    client.emit({
      event: 'message',
      data: buildMessageDto({
        id: 'a',
        fromMe: false,
        sentAt: NOW.toISOString(),
        receivedAt: NOW.toISOString()
      })
    })
    await flush()

    expect(published).toMatchObject([{ event: 'message', sessionId: SESSION, seq: 1 }])
    expect(redis.set).toHaveBeenCalledWith(`dedupe:${SESSION}:message:a`, '1', 'EX', 600, 'NX')
    expect(redis.incr).toHaveBeenCalledWith(`seq:${SESSION}`)
    expect(messages.upsert).toHaveBeenCalledTimes(1)
  })

  describe('flushAll', () => {
    const heldMessage = (): ReturnType<typeof buildMessageDto> =>
      buildMessageDto({
        id: 'held',
        fromMe: false,
        sentAt: new Date(NOW.getTime() - 30_000).toISOString(),
        receivedAt: NOW.toISOString()
      })

    it('publishes what the order buffer holds without waiting for its window', async () => {
      const { service, published } = build()
      const client = new FakeWhatsAppClient(SESSION)
      await service.open(SESSION, client, { orderingEnabled: true })
      client.emit({ event: 'message', data: heldMessage() })
      await flush()
      expect(published).toEqual([])

      await service.flushAll()

      expect(published).toMatchObject([{ event: 'message', sessionId: SESSION, seq: 1 }])
    })

    // Only the kind of what was thrown: a message could hold data of a chat
    it('says the kind of a flush that failed with something that is not an error', async () => {
      const { service } = build()
      await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })
      jest
        .spyOn(SessionEventPipeline.prototype, 'flush')
        .mockRejectedValueOnce('5215500000001@c.us')

      await service.flushAll()

      expect(errorLog).toHaveBeenCalledWith(
        `Flushing the order buffers failed (session ${SESSION}): string`
      )
    })

    it('publishes no incoming message once it flushed', async () => {
      const { service, published } = build()
      const client = new FakeWhatsAppClient(SESSION)
      await service.open(SESSION, client, { orderingEnabled: true })
      await service.flushAll()

      client.emit({ event: 'message', data: buildMessageDto({ id: 'late', fromMe: false }) })
      await flush()

      expect(published).toEqual([])
    })

    it('gives up after its bound, logs the error kind and rejects nothing', async () => {
      const { service, published, messages } = build()
      // The store never answers, so the intake never finishes and the flush cannot either
      messages.upsert.mockReturnValue(new Promise(() => undefined))
      const client = new FakeWhatsAppClient(SESSION)
      await service.open(SESSION, client, { orderingEnabled: true })
      client.emit({ event: 'message', data: heldMessage() })
      await flush()

      const done = service.flushAll()
      await jest.advanceTimersByTimeAsync(5000)

      await expect(done).resolves.toBeUndefined()
      expect(published).toEqual([])
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringContaining(`Flushing the order buffers failed (session ${SESSION})`)
      )
    })
  })

  it('treats a key Redis already has as a repeat', async () => {
    const { service, published, redis } = build()
    redis.set.mockResolvedValueOnce(null)
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: false }) })
    await flush()

    expect(published).toEqual([])
  })

  describe('when Redis loses its dedupe keys', () => {
    const emitTwice = async (built: Built): Promise<void> => {
      const client = new FakeWhatsAppClient(SESSION)
      await built.service.open(SESSION, client, { orderingEnabled: true })
      const data = buildMessageDto({ id: 'a', fromMe: false })
      client.emit({ event: 'message', data })
      client.emit({ event: 'message', data })
      await flush()
    }

    it('does not publish a message event twice: the database remembers it', async () => {
      const built = build()
      // Redis answers OK both times (the key was lost); the database knows the second is a repeat
      built.messages.claimEvent.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

      await emitTwice(built)

      expect(built.published).toMatchObject([{ event: 'message', seq: 1 }])
      expect(built.messages.claimEvent).toHaveBeenCalledWith(SESSION, 'a', 'message')
    })

    it('asks only for the events that republish a message, and for message_create apart', async () => {
      const built = build()
      const client = new FakeWhatsAppClient(SESSION)
      await built.service.open(SESSION, client, { orderingEnabled: true })

      const data = buildMessageDto({ id: 'a', fromMe: false })
      client.emit({ event: 'message_create', data })
      client.emit({ event: 'message', data })
      client.emit({ event: 'message_ack', data: { message: data, ack: 2 } })
      await flush()

      expect(built.messages.claimEvent.mock.calls).toEqual([
        [SESSION, 'a', 'message_create'],
        [SESSION, 'a', 'message']
      ])
    })

    it('does not ask the database for a message the dedupe of Redis already refused', async () => {
      const built = build()
      built.redis.set.mockResolvedValueOnce(null)

      await emitTwice(built)

      expect(built.messages.claimEvent).toHaveBeenCalledTimes(1)
    })

    it('publishes anyway when the database cannot answer: delivery stays at-least-once', async () => {
      const built = build()
      built.messages.claimEvent.mockRejectedValueOnce(new Error('db down'))
      const client = new FakeWhatsAppClient(SESSION)
      await built.service.open(SESSION, client, { orderingEnabled: true })

      client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: false }) })
      await flush()

      expect(built.published).toMatchObject([{ event: 'message' }])
    })

    it('does not admit a reconciled message the database already saw', async () => {
      const built = build()
      built.messages.claimEvent.mockResolvedValueOnce(false)
      const client = new FakeWhatsAppClient(SESSION)
      await built.service.open(SESSION, client, { orderingEnabled: true })

      const count = await built.service.reconcile(SESSION, [
        buildMessageDto({ id: 'a', fromMe: false })
      ])

      expect(count).toBe(0)
    })
  })

  it('holds late messages only when both the gateway and the session have ordering on', async () => {
    const late = buildMessageDto({
      id: 'late',
      fromMe: false,
      sentAt: new Date(NOW.getTime() - 20_000).toISOString(),
      receivedAt: NOW.toISOString()
    })
    const on = build()
    const off = build({ INBOUND_ORDERING_ENABLED: 'false' })
    const sessionOff = build()
    const clients = [on, off, sessionOff].map(() => new FakeWhatsAppClient(SESSION))
    await on.service.open(SESSION, clients[0] as FakeWhatsAppClient, { orderingEnabled: true })
    await off.service.open(SESSION, clients[1] as FakeWhatsAppClient, { orderingEnabled: true })
    await sessionOff.service.open(SESSION, clients[2] as FakeWhatsAppClient, {
      orderingEnabled: false
    })

    for (const client of clients) client.emit({ event: 'message', data: late })
    await flush()

    expect(on.published).toEqual([])
    expect(off.published).toHaveLength(1)
    expect(sessionOff.published).toHaveLength(1)
  })

  it('reads the ordering window from the configuration', async () => {
    const { service, published } = build({ INBOUND_ORDER_WINDOW_MS: '200' })
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })
    const late = buildMessageDto({
      id: 'late',
      fromMe: false,
      sentAt: new Date(NOW.getTime() - 20_000).toISOString(),
      receivedAt: NOW.toISOString()
    })

    client.emit({ event: 'message', data: late })
    await jest.advanceTimersByTimeAsync(199)
    expect(published).toEqual([])
    await jest.advanceTimersByTimeAsync(1)

    expect(published).toHaveLength(1)
  })

  it('closes the pipeline a session had when it opens it again', async () => {
    const { service } = build()
    const first = new FakeWhatsAppClient(SESSION)
    const second = new FakeWhatsAppClient(SESSION)

    await service.open(SESSION, first, { orderingEnabled: true })
    await service.open(SESSION, second, { orderingEnabled: true })

    expect(first.listenerCount).toBe(0)
    expect(second.listenerCount).toBe(1)
  })

  it('holds and settles through the registered policy for a message it cannot store', async () => {
    const { service, messages } = build()
    const policy = policyOf(() => Promise.resolve(false))
    messages.upsert.mockRejectedValue(new Error('db down'))
    const client = new FakeWhatsAppClient(SESSION)
    service.setIncomingPolicy(policy)

    await service.open(SESSION, client, { orderingEnabled: true })
    client.emit({
      event: 'message',
      data: buildMessageDto({ id: 'a', fromMe: false, body: 'stop', chatId: 'c@c.us' })
    })
    client.emit({ event: 'ready', data: {} })
    await flush()

    expect(policy.hold).toHaveBeenCalledWith(SESSION, 'c@c.us', 'stop')
    expect(policy.settle).toHaveBeenCalledWith(SESSION)
  })

  it('publishes chat_suppressed for a session, open or not', async () => {
    const { service, published } = build()

    await service.announceSuppressed(SESSION, 'c@c.us')
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })
    await service.announceSuppressed(SESSION, 'd@c.us')

    expect(published.map(envelope => envelope.data)).toEqual([
      { chatId: 'c@c.us', reason: 'opt_out' },
      { chatId: 'd@c.us', reason: 'opt_out' }
    ])
  })

  it('hands the registered send policy the incoming messages of a session opened afterwards', async () => {
    const { service, published, messages } = build()
    const hook = jest.fn((_sessionId: string, _chatId: string, _text: string) =>
      Promise.resolve(true)
    )
    const policy = policyOf(hook)
    const client = new FakeWhatsAppClient(SESSION)
    service.setIncomingPolicy(policy)

    await service.open(SESSION, client, { orderingEnabled: true })
    client.emit({
      event: 'message',
      data: buildMessageDto({ id: 'a', fromMe: false, body: 'stop', chatId: 'c@c.us' })
    })
    await flush()

    expect(hook).toHaveBeenCalledWith(SESSION, 'c@c.us', 'stop')
    expect(messages.markPolicyHandled).toHaveBeenCalledWith(SESSION, ['a'], expect.any(Date))
    expect(published.map(envelope => envelope.event)).toEqual(['chat_suppressed', 'message'])
  })

  it('uses a policy registered after the session opened', async () => {
    const { service } = build()
    const hook = jest.fn((_s: string, _c: string, _t: string) => Promise.resolve(false))
    const policy = policyOf(hook)
    const client = new FakeWhatsAppClient(SESSION)

    await service.open(SESSION, client, { orderingEnabled: true })
    service.setIncomingPolicy(policy)
    client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: false }) })
    await flush()

    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('stops handing messages to a policy that was removed', async () => {
    const { service, messages } = build()
    const hook = jest.fn((_s: string, _c: string, _t: string) => Promise.resolve(false))
    const policy = policyOf(hook)
    const client = new FakeWhatsAppClient(SESSION)
    service.setIncomingPolicy(policy)()

    await service.open(SESSION, client, { orderingEnabled: true })
    client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: false }) })
    await flush()

    expect(hook).not.toHaveBeenCalled()
    expect(messages.markPolicyHandled).not.toHaveBeenCalled()
  })

  // Whoever removes its registration late must not take away the one that replaced it
  it('keeps a newer policy when an older one is removed', async () => {
    const { service } = build()
    const hook = jest.fn((_s: string, _c: string, _t: string) => Promise.resolve(false))
    const removeOlder = service.setIncomingPolicy(policyOf(() => Promise.resolve(false)))
    service.setIncomingPolicy(policyOf(hook))
    removeOlder()
    const client = new FakeWhatsAppClient(SESSION)

    await service.open(SESSION, client, { orderingEnabled: true })
    client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: false }) })
    await flush()

    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('keeps a single pipeline when a session is opened twice at the same time', async () => {
    const { service } = build()
    const first = new FakeWhatsAppClient(SESSION)
    const second = new FakeWhatsAppClient(SESSION)

    await Promise.all([
      service.open(SESSION, first, { orderingEnabled: true }),
      service.open(SESSION, second, { orderingEnabled: true })
    ])

    expect(first.listenerCount).toBe(0)
    expect(second.listenerCount).toBe(1)
  })

  it('stops a session and ignores one it does not know', async () => {
    const { service } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    await service.close(SESSION)
    await service.close('unknown')

    expect(client.listenerCount).toBe(0)
  })

  it('stops every session on shutdown', async () => {
    const { service } = build()
    const a = new FakeWhatsAppClient('a')
    const b = new FakeWhatsAppClient('b')
    await service.open('a', a, { orderingEnabled: true })
    await service.open('b', b, { orderingEnabled: true })

    await service.onApplicationShutdown()

    expect([a.listenerCount, b.listenerCount]).toEqual([0, 0])
  })

  it('gives the events it publishes the same seq counter as the ones of the client', async () => {
    const { service, published } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    client.emit({ event: 'ready', data: {} })
    await flush()
    await service.publish(SESSION, 'session_status', { status: 'ready', previous: 'starting' })
    await service.publish('other', 'ping', {})

    expect(published.map(envelope => [envelope.sessionId, envelope.event, envelope.seq])).toEqual([
      [SESSION, 'ready', 1],
      [SESSION, 'session_status', 2],
      ['other', 'ping', 3]
    ])
  })

  it('rejects a publish when Redis cannot give a seq', async () => {
    const { service, redis, published } = build()
    redis.incr.mockRejectedValueOnce(new Error('redis down'))

    await expect(service.publish(SESSION, 'ping', {})).rejects.toThrow('redis down')

    expect(published).toEqual([])
  })

  it('fails at once, without waiting for a timeout, while Redis is not connected', async () => {
    const { service, redis, published, messages } = build()
    redis.status = 'reconnecting'
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    await expect(service.publish(SESSION, 'ping', {})).rejects.toThrow('redis is not connected')
    client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: false }) })
    await flush()

    expect(redis.incr).not.toHaveBeenCalled()
    // The dedupe is skipped, the message is stored, and it waits for the replay
    expect(redis.set).not.toHaveBeenCalled()
    expect(messages.upsert).toHaveBeenCalledTimes(1)
    expect(published).toEqual([])
  })

  it('goes on when the dedupe does not answer within a second', async () => {
    const { service, redis, published } = build()
    redis.set.mockImplementationOnce(() => new Promise<string>(() => undefined))
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: false }) })
    await jest.advanceTimersByTimeAsync(999)
    expect(published).toEqual([])
    await jest.advanceTimersByTimeAsync(1)

    expect(published).toMatchObject([{ event: 'message' }])
  })

  it('publishes no incoming message on a session opened after the shutdown flush', async () => {
    const { service, published } = build()
    await service.flushAll()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    client.emit({
      event: 'message',
      data: buildMessageDto({
        id: 'a',
        fromMe: false,
        sentAt: NOW.toISOString(),
        receivedAt: NOW.toISOString()
      })
    })
    await flush()

    expect(published).toEqual([])
  })

  it('waits, for a bound, for a close that left the map before it saves the bounds', async () => {
    const { service, messages, sessions } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })
    await service.publish(SESSION, 'session_status', { status: 'ready', previous: 'qr' })
    let stored: () => void = () => undefined
    messages.upsert.mockImplementationOnce(
      () => new Promise(resolve => (stored = () => resolve({})))
    )
    client.emit({ event: 'message', data: buildMessageDto({ id: 'a', fromMe: true }) })
    await flush()
    void service.close(SESSION)
    let ended = false

    const all = service.closeAll().then(() => (ended = true))
    await flush()
    expect(ended).toBe(false)
    expect(sessions.update).not.toHaveBeenCalled()
    stored()
    await jest.advanceTimersByTimeAsync(1000)
    await all

    expect(ended).toBe(true)
  })

  it('replays the stored message once Redis is connected again', async () => {
    const { service, redis, published, messages } = build()
    redis.status = 'reconnecting'
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })
    const dto = buildMessageDto({
      id: 'a',
      fromMe: false,
      sentAt: NOW.toISOString(),
      receivedAt: NOW.toISOString()
    })
    messages.listUnemitted.mockImplementation(() =>
      Promise.resolve([
        {
          id: 'a',
          sessionId: SESSION,
          chatId: dto.chatId,
          direction: 'in',
          dto: JSON.parse(JSON.stringify(dto)) as unknown
        }
      ])
    )

    client.emit({ event: 'message', data: dto })
    await flush()
    expect(published).toEqual([])
    redis.status = 'ready'
    await jest.advanceTimersByTimeAsync(5000 + 1500)

    expect(published).toMatchObject([{ event: 'message', seq: 1 }])
  })

  it('gives up on a Redis that does not answer instead of stalling the stream', async () => {
    const { service, redis, published } = build()
    redis.incr.mockImplementationOnce(() => new Promise<number>(() => undefined))

    const stalled = service.publish(SESSION, 'ping', {})
    const outcome = expect(stalled).rejects.toMatchObject({ code: 'WHATSAPP_TIMEOUT' })
    await jest.advanceTimersByTimeAsync(5000)
    await outcome
    await service.publish(SESSION, 'ping', {})

    expect(published).toHaveLength(1)
  })
})

describe('EventPipelineService seq bound', () => {
  it('starts above the bound the database holds, and corrects Redis', async () => {
    const { service, published, sessions, redis } = build()
    sessions.findById.mockResolvedValue({ seqHighWater: 250n })
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })

    await service.publish(SESSION, 'ping', {})

    expect(published.map(envelope => envelope.seq)).toEqual([251])
    expect(redis.set).toHaveBeenCalledWith(`seq:${SESSION}`, 251)
    expect(sessions.raiseSeqHighWater).toHaveBeenCalledWith(SESSION, 350n)
  })

  it('does not open a session whose bound cannot be read', async () => {
    const { service, sessions } = build()
    sessions.findById.mockRejectedValue(new Error('db down'))
    await expect(
      service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })
    ).rejects.toThrow('db down')
  })

  it('stops waiting for a database that does not answer', async () => {
    const { service, sessions } = build()
    sessions.findById.mockReturnValue(new Promise(() => undefined))
    const opening = service.open(SESSION, new FakeWhatsAppClient(SESSION), {
      orderingEnabled: true
    })
    const failed = expect(opening).rejects.toMatchObject({ code: 'WHATSAPP_TIMEOUT' })
    await jest.advanceTimersByTimeAsync(5000)
    await failed
  })

  it('keeps publishing when the bound cannot be written', async () => {
    const { service, published, sessions } = build()
    sessions.raiseSeqHighWater.mockRejectedValue(new Error('db down'))
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })

    await service.publish(SESSION, 'ping', {})
    await service.publish(SESSION, 'ping', {})

    expect(published.map(envelope => envelope.seq)).toEqual([1, 2])
  })

  it('keeps the count when a session is closed and its last status is published', async () => {
    const { service, published, sessions } = build()
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })
    await service.publish(SESSION, 'ping', {})
    await service.close(SESSION)
    await service.publish(SESSION, 'ping', {})

    expect(published.map(envelope => envelope.seq)).toEqual([1, 2])
    expect(sessions.raiseSeqHighWater).toHaveBeenCalledTimes(1)
    expect(sessions.update).not.toHaveBeenCalled()
  })

  it('brings the bound to the last seq at shutdown, after the pipelines flushed', async () => {
    const { service, sessions } = build()
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })
    await service.publish(SESSION, 'ping', {})
    await service.publish(SESSION, 'ping', {})

    await service.closeAll()

    expect(sessions.update).toHaveBeenLastCalledWith(SESSION, { seqHighWater: 2n })
  })

  it('forgets the count of a deleted session', async () => {
    const { service, published, sessions } = build()
    await service.publish(SESSION, 'ping', {})
    service.forget(SESSION)
    sessions.findById.mockResolvedValue(null)
    await service.publish(SESSION, 'ping', {})

    // Redis was not touched here, so the mock counter went on: what matters is that the bound is
    // read again from the database
    expect(sessions.findById).toHaveBeenCalledTimes(2)
    expect(published).toHaveLength(2)
  })
})

describe('EventPipelineService reconcile', () => {
  const missed = (id: string, sentAt: string) =>
    buildMessageDto({ id, fromMe: false, sentAt, receivedAt: NOW.toISOString() })

  it('stores what the reconciliation found and publishes it as one sorted burst', async () => {
    const { service, published, messages, redis, sessions } = build()
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })

    const count = await service.reconcile(SESSION, [
      missed('b', '2026-10-27T11:00:02.000Z'),
      missed('a', '2026-10-27T11:00:01.000Z')
    ])
    await jest.advanceTimersByTimeAsync(1500)

    expect(count).toBe(2)
    expect(messages.upsert).toHaveBeenCalledTimes(2)
    expect(redis.set).toHaveBeenCalledWith(`dedupe:${SESSION}:message:a`, '1', 'EX', 600, 'NX')
    expect(published.map(envelope => envelope.event)).toEqual([
      'message',
      'message',
      'message_batch'
    ])
    expect(published[0]).toMatchObject({ data: { id: 'a' } })
    expect(published[1]).toMatchObject({ data: { id: 'b' } })
    expect(published[2]).toMatchObject({
      data: { reason: 'reconcile', count: 2, messages: [{ id: 'a' }, { id: 'b' }] }
    })
    expect(published.map(envelope => envelope.seq)).toEqual([1, 2, 3])
    expect(messages.markEmitted).toHaveBeenCalledWith(SESSION, ['a', 'b'], expect.any(Date))
    // A recovered message is old news: it must not move the baseline of the next reconciliation
    expect(sessions.update).not.toHaveBeenCalled()
  })

  it('publishes the reconciled burst without a message_batch when MESSAGE_BATCH_ENABLED is false', async () => {
    const { service, published, messages } = build({ MESSAGE_BATCH_ENABLED: 'false' })
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })

    await service.reconcile(SESSION, [
      missed('b', '2026-10-27T11:00:02.000Z'),
      missed('a', '2026-10-27T11:00:01.000Z')
    ])
    await jest.advanceTimersByTimeAsync(1500)

    expect(published.map(envelope => envelope.event)).toEqual(['message', 'message'])
    expect(published.map(envelope => envelope.seq)).toEqual([1, 2])
    expect(messages.markEmitted).toHaveBeenCalledWith(SESSION, ['a', 'b'], expect.any(Date))
  })

  it('sorts a live message that arrives meanwhile into the same burst', async () => {
    const { service, published } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    await service.reconcile(SESSION, [missed('old', '2026-10-27T11:00:01.000Z')])
    client.emit({
      event: 'message',
      data: buildMessageDto({
        id: 'live',
        fromMe: false,
        sentAt: NOW.toISOString(),
        receivedAt: NOW.toISOString()
      })
    })
    await jest.advanceTimersByTimeAsync(1500)

    expect(published.map(envelope => envelope.event)).toEqual([
      'message',
      'message',
      'message_batch'
    ])
    expect(published[0]).toMatchObject({ data: { id: 'old' } })
    expect(published[1]).toMatchObject({ data: { id: 'live' } })
    expect(published[2]).toMatchObject({ data: { reason: 'reconcile', count: 2 } })
  })

  it('goes on without the dedupe while Redis is down', async () => {
    const { service, published, redis, messages } = build()
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })

    redis.status = 'reconnecting'
    const count = await service.reconcile(SESSION, [missed('a', '2026-10-27T11:00:01.000Z')])
    redis.status = 'ready'
    await jest.advanceTimersByTimeAsync(1500)

    expect(count).toBe(1)
    expect(redis.set).not.toHaveBeenCalled()
    expect(messages.upsert).toHaveBeenCalledTimes(1)
    expect(published).toMatchObject([{ event: 'message', data: { id: 'a' } }])
  })

  it('skips a message the pipeline already saw', async () => {
    const { service, published, redis, messages } = build()
    redis.set.mockResolvedValueOnce(null)
    messages.findById.mockResolvedValueOnce({ id: 'a' })
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })

    const count = await service.reconcile(SESSION, [missed('a', '2026-10-27T11:00:01.000Z')])
    await jest.advanceTimersByTimeAsync(1500)

    expect(count).toBe(0)
    expect(messages.upsert).not.toHaveBeenCalled()
    expect(published).toHaveLength(0)
  })

  it('gives the claim back and skips a message that could not be stored', async () => {
    const { service, published, redis, messages } = build()
    messages.upsert.mockRejectedValueOnce(new Error('db down'))
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })

    const count = await service.reconcile(SESSION, [missed('a', '2026-10-27T11:00:01.000Z')])
    await jest.advanceTimersByTimeAsync(1500)

    expect(count).toBe(0)
    expect(redis.del).toHaveBeenCalledWith(`dedupe:${SESSION}:message:a`)
    expect(published).toHaveLength(0)
  })

  it('answers zero for a session with no open pipeline', async () => {
    const { service, messages } = build()

    await expect(
      service.reconcile(SESSION, [missed('a', '2026-10-27T11:00:01.000Z')])
    ).resolves.toBe(0)
    expect(messages.upsert).not.toHaveBeenCalled()
  })

  it('answers zero once the pipeline is closed', async () => {
    const { service, messages, published } = build()
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: true })
    const pending = service.reconcile(SESSION, [missed('a', '2026-10-27T11:00:01.000Z')])
    await service.close(SESSION)

    await expect(pending).resolves.toBe(0)
    expect(messages.upsert).not.toHaveBeenCalled()
    expect(published).toHaveLength(0)
    await expect(
      service.reconcile(SESSION, [missed('b', '2026-10-27T11:00:01.000Z')])
    ).resolves.toBe(0)
  })

  it('publishes straight away when ordering is off', async () => {
    const { service, published } = build()
    await service.open(SESSION, new FakeWhatsAppClient(SESSION), { orderingEnabled: false })

    await service.reconcile(SESSION, [missed('a', '2026-10-27T11:00:01.000Z')])
    await flush()

    expect(published).toMatchObject([{ event: 'message', data: { id: 'a' } }])
  })
})

describe('EventPipelineService last activity', () => {
  const live = (id: string, sentAt: Date = NOW) =>
    ({
      event: 'message',
      data: buildMessageDto({
        id,
        fromMe: false,
        sentAt: sentAt.toISOString(),
        receivedAt: sentAt.toISOString()
      })
    }) as const

  it('saves lastEventAt when an incoming message arrives', async () => {
    const { service, sessions } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    client.emit(live('a'))
    await flush()

    expect(sessions.update).toHaveBeenCalledWith(SESSION, { lastEventAt: NOW })
  })

  it('does not count the events of the session itself', async () => {
    const { service, sessions } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })

    client.emit({ event: 'ready', data: {} })
    await service.publish(SESSION, 'ping', {})
    await flush()

    expect(sessions.update).not.toHaveBeenCalled()
  })

  it('writes the latest activity when the session stops', async () => {
    const { service, sessions } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })
    client.emit(live('a'))
    await flush()
    await jest.advanceTimersByTimeAsync(5000)
    client.emit(live('b', new Date(NOW.getTime() + 5000)))
    await flush()

    await service.close(SESSION)

    expect(sessions.update).toHaveBeenLastCalledWith(SESSION, {
      lastEventAt: new Date(NOW.getTime() + 5000)
    })
  })

  it('drops the pending activity of a deleted session', async () => {
    const { service, sessions } = build()
    const client = new FakeWhatsAppClient(SESSION)
    await service.open(SESSION, client, { orderingEnabled: true })
    client.emit(live('a'))
    await flush()
    await jest.advanceTimersByTimeAsync(1000)
    client.emit(live('b', new Date(NOW.getTime() + 1000)))
    await flush()
    sessions.update.mockClear()

    service.forget(SESSION)
    await service.close(SESSION)

    expect(sessions.update).not.toHaveBeenCalled()
  })
})
