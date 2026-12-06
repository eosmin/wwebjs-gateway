import { Logger } from '@nestjs/common'

import { FakeWhatsAppClient, buildMessageDto } from '../../tests/helpers/fake-whatsapp-client.js'
import type { StoredMessage } from '../database/models.js'
import type {
  NewStoredMessage,
  UnemittedQuery
} from '../database/repositories/messages.repository.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import type { MessageDto } from '../types/dto.js'
import type { EventEnvelope } from '../types/events.js'

import type { ParkedFollowers } from './event-pipeline.parked.js'
import { EventSequencer } from './event-pipeline.sequencer.js'
import {
  MAX_WAITING_EVENTS,
  SessionEventPipeline,
  type PipelineMessages,
  type SessionPipelineOptions,
  type HeldRelease
} from './event-pipeline.session.js'
import type { ClientEvent } from './whatsapp-client.port.js'

const SESSION = 'support-line'
const CHAT = '5215500000001@c.us'
const OTHER_CHAT = '5215500000002@c.us'
const NOW = new Date('2026-10-27T12:00:00.000Z')

const OPTIONS: SessionPipelineOptions = {
  sessionId: SESSION,
  orderingEnabled: true,
  batchEnabled: true,
  order: { lateThresholdS: 3, windowMs: 1500, maxHoldMs: 5000, maxMessages: 200 },
  storeBodies: true,
  replayDelayMs: 5000,
  maxReplayDelayMs: 60_000,
  fetchTimeoutMs: 10_000,
  policyTimeoutMs: 2000
}

type Row = StoredMessage

// The messages table, in memory, with the semantics of the repository
class MemoryMessages implements PipelineMessages {
  readonly rows = new Map<string, Row>()
  failUpsert = false
  upsertError = new Error('db down')

  upsert(message: NewStoredMessage): Promise<Row> {
    if (this.failUpsert) return Promise.reject(this.upsertError)
    let row = this.rows.get(message.id)
    if (!row) {
      row = {
        ...message,
        origin: message.origin ?? null,
        emittedAt: null,
        policyHandledAt: null,
        policyText: message.policyText ?? null,
        seenEvents: [],
        createdAt: new Date()
      } as unknown as Row
      this.rows.set(message.id, row)
    }
    return Promise.resolve(row)
  }

  claimEvent(_sessionId: string, id: string, event: string): Promise<boolean> {
    const row = this.rows.get(id)
    if (!row || row.seenEvents.includes(event)) return Promise.resolve(false)
    row.seenEvents.push(event)
    return Promise.resolve(true)
  }

  updateAck(_sessionId: string, id: string, ack: number): Promise<boolean> {
    const row = this.rows.get(id)
    if (!row || (row.ack !== null && row.ack >= ack)) return Promise.resolve(false)
    row.ack = ack
    return Promise.resolve(true)
  }

  markEmitted(_sessionId: string, ids: string[], at: Date): Promise<number> {
    let count = 0
    for (const id of ids) {
      const row = this.rows.get(id)
      if (row && row.emittedAt === null) {
        row.emittedAt = at
        count += 1
      }
    }
    return Promise.resolve(count)
  }

  markPolicyHandled(_sessionId: string, ids: string[], at: Date): Promise<number> {
    let count = 0
    for (const id of ids) {
      const row = this.rows.get(id)
      if (row && row.policyHandledAt === null) {
        row.policyHandledAt = at
        row.policyText = null
        count += 1
      }
    }
    return Promise.resolve(count)
  }

  listPolicyPending(): Promise<Row[]> {
    return Promise.resolve(
      [...this.rows.values()]
        .filter(row => row.direction === 'in' && row.policyHandledAt === null)
        .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
    )
  }

  listUnemitted({ chatId, limit }: UnemittedQuery): Promise<Row[]> {
    return Promise.resolve(this.unemitted(chatId).slice(0, limit))
  }

  listUnemittedChats(): Promise<string[]> {
    return Promise.resolve([...new Set(this.unemitted().map(row => row.chatId))])
  }

  private unemitted(chatId?: string): Row[] {
    return [...this.rows.values()]
      .filter(
        row =>
          row.direction === 'in' &&
          row.emittedAt === null &&
          (chatId === undefined || row.chatId === chatId)
      )
      .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())
  }

  findById(_sessionId: string, id: string): Promise<Row | null> {
    return Promise.resolve(this.rows.get(id) ?? null)
  }
}

// The parked followers, in memory; they outlive a pipeline as the Redis lists do
class MemoryParked implements ParkedFollowers {
  readonly lists = new Map<string, ClientEvent[]>()

  add(_sessionId: string, messageId: string, event: ClientEvent): Promise<void> {
    this.lists.set(messageId, [...(this.lists.get(messageId) ?? []), event])
    return Promise.resolve()
  }

  list(_sessionId: string, messageId: string): Promise<ClientEvent[]> {
    return Promise.resolve([...(this.lists.get(messageId) ?? [])])
  }

  remove(_sessionId: string, messageIds: string[]): Promise<void> {
    for (const id of messageIds) this.lists.delete(id)
    return Promise.resolve()
  }
}

interface Env {
  parked: MemoryParked
  messages: MemoryMessages
  published: EventEnvelope[]
  seen: Set<string>
  counter: { seq: number }
  client: FakeWhatsAppClient
  metrics: MetricsService
  nextSeq: jest.Mock<Promise<number>, [string]>
  claim: jest.Mock<Promise<boolean>, [string]>
  unclaim: jest.Mock<Promise<void>, [string]>
  noteIncoming: jest.Mock<void, [Date]>
  handleIncoming: jest.Mock<Promise<boolean>, [string, string]>
  holdIncoming: jest.Mock<Promise<HeldRelease | undefined>, [string, string]>
  settleHeld: jest.Mock<Promise<void>, []>
}

// The database and Redis (the dedupe keys and the seq counter) outlive a pipeline, as they outlive
// a crashed process: the environment of a restart takes them from the one that crashed
function environment(previous?: Env): Env {
  const published: EventEnvelope[] = []
  const seen = previous?.seen ?? new Set<string>()
  const counter = previous?.counter ?? { seq: 0 }
  return {
    parked: previous?.parked ?? new MemoryParked(),
    messages: previous?.messages ?? new MemoryMessages(),
    published,
    seen,
    counter,
    client: new FakeWhatsAppClient(SESSION),
    metrics: new MetricsService(),
    nextSeq: jest.fn((_sessionId: string) => Promise.resolve(++counter.seq)),
    claim: jest.fn(key => Promise.resolve(!seen.has(key) && Boolean(seen.add(key)))),
    noteIncoming: jest.fn<void, [Date]>(),
    handleIncoming: jest.fn((_chatId: string, _text: string) => Promise.resolve(false)),
    holdIncoming: jest.fn((_chatId: string, _text: string) => Promise.resolve(undefined)),
    settleHeld: jest.fn(() => Promise.resolve()),
    unclaim: jest.fn((key: string) => {
      seen.delete(key)
      return Promise.resolve()
    })
  }
}

function start(env: Env, options: Partial<SessionPipelineOptions> = {}): SessionEventPipeline {
  const sequencer = new EventSequencer({
    nextSeq: sessionId => env.nextSeq(sessionId),
    publish: envelope => env.published.push(envelope)
  })
  const pipeline = new SessionEventPipeline(
    { ...OPTIONS, ...options },
    {
      client: env.client,
      messages: env.messages,
      sequencer,
      claim: key => env.claim(key),
      unclaim: key => env.unclaim(key),
      noteIncoming: at => env.noteIncoming(at),
      handleIncoming: (chatId, text) => env.handleIncoming(chatId, text),
      holdIncoming: (chatId, text) => env.holdIncoming(chatId, text),
      settleHeld: () => env.settleHeld(),
      parked: env.parked,
      metrics: env.metrics.metrics
    }
  )
  pipeline.start()
  return pipeline
}

// A message the sender wrote `writtenAgoS` seconds before the gateway got it (now)
function incoming(
  id: string,
  writtenAgoS: number,
  overrides: Partial<MessageDto> = {}
): MessageDto {
  return buildMessageDto({
    id,
    chatId: CHAT,
    fromMe: false,
    from: CHAT,
    body: `text of ${id}`,
    sentAt: new Date(Date.now() - writtenAgoS * 1000).toISOString(),
    receivedAt: new Date().toISOString(),
    ...overrides
  })
}

const message = (data: MessageDto): ClientEvent => ({ event: 'message', data })
const created = (data: MessageDto): ClientEvent => ({ event: 'message_create', data })
const ack = (data: MessageDto, level: number): ClientEvent => ({
  event: 'message_ack',
  data: { message: data, ack: level }
})

const advance = (ms: number): Promise<void> => jest.advanceTimersByTimeAsync(ms)

const names = (env: Env): string[] =>
  env.published.map(envelope => {
    const data = envelope.data as { id?: string; message?: { id: string } }
    return `${envelope.event}:${data.id ?? data.message?.id ?? ''}`
  })

const seqs = (env: Env): number[] => env.published.map(envelope => envelope.seq)

const countOf = (env: Env, stage: string): Promise<number> =>
  env.metrics.registry
    .getSingleMetricAsString('gw_pipeline_errors_total')
    .then(text => Number(new RegExp(`stage="${stage}"\\} (\\d+)`).exec(text)?.[1] ?? 0))

let errorLog: jest.SpyInstance
let pipelines: SessionEventPipeline[]
// Timers the metrics registry keeps; the pipeline's own are the ones above it
let baseTimers = 0
const pipelineTimers = (): number => jest.getTimerCount() - baseTimers

function open(env: Env, options: Partial<SessionPipelineOptions> = {}): SessionEventPipeline {
  baseTimers = jest.getTimerCount()
  const pipeline = start(env, options)
  pipelines.push(pipeline)
  return pipeline
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation()
  pipelines = []
})

afterEach(async () => {
  await Promise.all(pipelines.map(pipeline => pipeline.close()))
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe('SessionEventPipeline', () => {
  describe('publishing', () => {
    it('publishes a message that is not late at once, stores it and marks it as emitted', async () => {
      const env = environment()
      open(env)

      env.client.emit(message(incoming('a', 1)))
      await advance(0)

      expect(names(env)).toEqual(['message:a'])
      expect(env.published[0]?.data).not.toHaveProperty('ordering')
      expect(env.messages.rows.get('a')?.emittedAt).toEqual(NOW)
    })

    it('lets the events that carry no message straight through, in order', async () => {
      const env = environment()
      open(env)

      env.client.emit({ event: 'authenticated', data: {} })
      env.client.emit({ event: 'ready', data: {} })
      env.client.emit({ event: 'change_state', data: { state: 'CONNECTED' } })
      await advance(0)

      expect(env.published.map(envelope => envelope.event)).toEqual([
        'authenticated',
        'ready',
        'change_state'
      ])
      expect(seqs(env)).toEqual([1, 2, 3])
    })

    it('counts every event it receives', async () => {
      const env = environment()
      open(env)

      env.client.emit({ event: 'ready', data: {} })
      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      const body = await env.metrics.scrape()
      expect(body).toContain('gw_events_total{event="ready"} 1')
      expect(body).toContain('gw_events_total{event="message"} 1')
    })

    it('counts an event the adapter could not map, until it is closed', async () => {
      const env = environment()
      const pipeline = open(env)

      env.client.skip('message')
      await pipeline.close()
      env.client.skip('message')

      expect(await env.metrics.scrape()).toContain('gw_events_skipped_total{event="message"} 1')
    })

    it('stops listening and ignores events once closed', async () => {
      const env = environment()
      const pipeline = open(env)

      await pipeline.close()
      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      expect(env.client.listenerCount).toBe(0)
      expect(env.published).toEqual([])
      expect(env.messages.rows.size).toBe(0)
    })

    it('closes twice without harm', async () => {
      const env = environment()
      const pipeline = open(env)

      await pipeline.close()

      await expect(pipeline.close()).resolves.toBeUndefined()
    })
  })

  describe('dedupe', () => {
    it('drops a message the client emits twice', async () => {
      const env = environment()
      open(env)

      env.client.emit(message(incoming('a', 0)))
      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      expect(names(env)).toEqual(['message:a'])
      expect(env.claim).toHaveBeenCalledWith(`dedupe:${SESSION}:message:a`)
    })

    it('treats message and message_create of one message as two events', async () => {
      const env = environment()
      open(env)

      env.client.emit(created(incoming('a', 0)))
      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      expect(names(env)).toEqual(['message_create:a', 'message:a'])
    })

    it('dedupes message_ack on the message and the ack', async () => {
      const env = environment()
      open(env)
      const sent = incoming('a', 0, { fromMe: true })

      env.client.emit(ack(sent, 2))
      env.client.emit(ack(sent, 2))
      env.client.emit(ack(sent, 3))
      await advance(0)

      expect(env.published.map(envelope => envelope.event)).toEqual(['message_ack', 'message_ack'])
    })

    it('does not dedupe the events without a message', async () => {
      const env = environment()
      open(env)

      env.client.emit({ event: 'ready', data: {} })
      env.client.emit({ event: 'ready', data: {} })
      await advance(0)

      expect(env.published).toHaveLength(2)
      expect(env.claim).not.toHaveBeenCalled()
    })

    it('does not publish a repeat when Redis lost its key: the stored message remembers', async () => {
      const env = environment()
      // Every claim of Redis succeeds, as after a flush
      env.claim.mockResolvedValue(true)
      open(env)

      env.client.emit(message(incoming('a', 0)))
      await advance(0)
      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      expect(names(env)).toEqual(['message:a'])
    })

    it('still publishes the twin event of a message under its own name', async () => {
      const env = environment()
      env.claim.mockResolvedValue(true)
      open(env)

      env.client.emit(message(incoming('a', 0)))
      env.client.emit({ event: 'message_create', data: incoming('a', 0) })
      await advance(0)

      expect(names(env)).toEqual(['message:a', 'message_create:a'])
    })

    it('goes on, and counts it, when Redis cannot answer', async () => {
      const env = environment()
      env.claim.mockRejectedValue(new Error('redis down'))
      open(env)

      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      expect(names(env)).toEqual(['message:a'])
      expect(await countOf(env, 'dedupe')).toBe(1)
    })
  })

  describe('store', () => {
    it('keeps the body only when the gateway is set to store bodies', async () => {
      const env = environment()
      open(env, { storeBodies: false })

      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      expect(env.messages.rows.get('a')?.body).toBeNull()
      expect(JSON.stringify(env.messages.rows.get('a')?.dto)).not.toContain('text of a')
      // The event itself still carries the text
      expect((env.published[0]?.data as MessageDto).body).toBe('text of a')
    })

    it('does not block the stream when the store fails', async () => {
      const env = environment()
      env.messages.failUpsert = true
      open(env)

      env.client.emit(message(incoming('a', 0)))
      await advance(0)

      expect(names(env)).toEqual(['message:a'])
      expect(await countOf(env, 'store')).toBe(1)
    })

    it('moves the stored ack forward with message_ack, and never creates a row from it', async () => {
      const env = environment()
      open(env)
      const sent = incoming('a', 0, { fromMe: true, ack: 1 })
      env.client.emit(created(sent))
      env.client.emit(ack(sent, 3))
      env.client.emit(ack(incoming('stranger', 0, { fromMe: false }), 3))
      await advance(0)

      expect(env.messages.rows.get('a')?.ack).toBe(3)
      expect(env.messages.rows.has('stranger')).toBe(false)
    })

    it('logs a failure with the error class only, never the message text', async () => {
      const env = environment()
      env.messages.failUpsert = true
      open(env)

      env.client.emit(message(incoming('a', 0, { body: 'top secret' })))
      await advance(0)

      const logged = (errorLog.mock.calls as unknown[][]).flat().join(' ')
      expect(logged).toContain('store failed')
      expect(logged).not.toContain('top secret')
      expect(logged).not.toContain('db down')
    })

    it('names the arguments Prisma refused, never their values', async () => {
      const env = environment()
      env.messages.failUpsert = true
      env.messages.upsertError = Object.assign(
        new Error(
          'Invalid `prisma.storedMessage.upsert()` invocation:\n{ body: "top secret" }\n' +
            'Argument `hasMedia` is missing.\n' +
            'Invalid value for argument `sentAt`: Provided Date object is invalid.\n' +
            'argument `leakedWord` was in the text'
        ),
        { name: 'PrismaClientValidationError' }
      )
      open(env)

      env.client.emit(message(incoming('a', 0, { body: 'top secret' })))
      await advance(0)

      const logged = (errorLog.mock.calls as unknown[][]).flat().join(' ')
      expect(logged).toContain('PrismaClientValidationError')
      expect(logged).toContain('hasMedia, sentAt')
      expect(logged).not.toContain('top secret')
      expect(logged).not.toContain('leakedWord')
    })
  })

  describe('order', () => {
    it('publishes a burst sorted by sentAt, with consecutive seq, flags and a batch', async () => {
      const env = environment()
      open(env)

      env.client.emit(message(incoming('third', 10)))
      env.client.emit(message(incoming('first', 30)))
      env.client.emit(message(incoming('second', 20)))
      await advance(0)
      expect(env.published).toEqual([])

      await advance(OPTIONS.order.windowMs)

      expect(names(env)).toEqual([
        'message:first',
        'message:second',
        'message:third',
        'message_batch:'
      ])
      expect(seqs(env)).toEqual([1, 2, 3, 4])
      const data = env.published.slice(0, 3).map(envelope => (envelope.data as MessageDto).ordering)
      expect(data.map(ordering => ordering?.held)).toEqual([true, true, true])
      expect(data.map(ordering => ordering?.reordered)).toEqual([true, true, true])
      expect(env.published[3]?.data).toMatchObject({ chatId: CHAT, count: 3, reason: 'burst' })
      expect([...env.messages.rows.values()].every(row => row.emittedAt !== null)).toBe(true)
    })

    it('counts the held messages in the metrics', async () => {
      const env = environment()
      open(env)

      env.client.emit(message(incoming('b', 10)))
      env.client.emit(message(incoming('a', 20)))
      await advance(OPTIONS.order.windowMs)

      const body = await env.metrics.scrape()
      expect(body).toContain('gw_ordering_held_total 2')
      expect(body).toContain('gw_ordering_reordered_total 2')
      expect(body).toContain('gw_ordering_hold_seconds_count 2')
    })

    it('uses the order WhatsApp Web shows to break a tie in the same second', async () => {
      const env = environment()
      const sentAt = new Date(Date.now() - 10_000).toISOString()
      const x = incoming('x', 10, { sentAt })
      const y = incoming('y', 10, { sentAt })
      env.client.script('fetchMessages', () => [y, x])
      open(env)

      env.client.emit(message(x))
      env.client.emit(message(y))
      await advance(OPTIONS.order.windowMs)

      expect(names(env).slice(0, 2)).toEqual(['message:y', 'message:x'])
      expect(env.client.callsOf('fetchMessages')[0]?.args).toEqual([CHAT, { limit: 7 }])
    })

    it('does not wait forever for a fetch that never settles', async () => {
      const env = environment()
      env.client.script('fetchMessages', () => new Promise<MessageDto[]>(() => undefined))
      open(env)

      env.client.emit(message(incoming('a', 10)))
      await advance(OPTIONS.order.windowMs + OPTIONS.fetchTimeoutMs)

      expect(names(env)).toEqual(['message:a'])
    })

    it('holds a message that arrives while the chat has a buffer open, to keep the order', async () => {
      const env = environment()
      open(env)

      env.client.emit(message(incoming('old', 10)))
      env.client.emit(message(incoming('live', 0)))
      await advance(OPTIONS.order.windowMs)

      expect(names(env).slice(0, 2)).toEqual(['message:old', 'message:live'])
    })

    it('does not let an event without a message overtake a batch being published', async () => {
      const env = environment()
      // The stamp of every event takes 100 ms
      let seq = 0
      env.nextSeq.mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve(++seq), 100))
      )
      open(env)

      env.client.emit(message(incoming('b', 10)))
      env.client.emit(message(incoming('a', 20)))
      await advance(OPTIONS.order.windowMs + 50)
      env.client.emit({ event: 'change_state', data: { state: 'CONNECTED' } })
      await advance(2000)

      expect(names(env)).toEqual(['message:a', 'message:b', 'message_batch:', 'change_state:'])
      expect(seqs(env)).toEqual([1, 2, 3, 4])
    })

    it('keeps seq strictly increasing across chats and direct events', async () => {
      const env = environment()
      open(env)

      env.client.emit(message(incoming('late', 10)))
      env.client.emit(message(incoming('other', 0, { chatId: OTHER_CHAT })))
      env.client.emit({ event: 'ready', data: {} })
      env.client.emit(message(incoming('late2', 9)))
      await advance(OPTIONS.order.windowMs)
      env.client.emit(message(incoming('after', 0)))
      await advance(0)

      expect(names(env)).toEqual([
        'message:other',
        'ready:',
        'message:late',
        'message:late2',
        'message_batch:',
        'message:after'
      ])
      expect(seqs(env)).toEqual([1, 2, 3, 4, 5, 6])
    })

    it('publishes the burst in order without a message_batch when the batch is off', async () => {
      const env = environment()
      open(env, { batchEnabled: false })

      env.client.emit(message(incoming('b', 10)))
      env.client.emit(message(incoming('a', 20)))
      await advance(OPTIONS.order.windowMs + 50)

      expect(names(env)).toEqual(['message:a', 'message:b'])
      expect(seqs(env)).toEqual([1, 2])
      expect([...env.messages.rows.values()].every(row => row.emittedAt !== null)).toBe(true)
    })

    it('still replays the rest of a failed burst, without a message_batch, when the batch is off', async () => {
      const env = environment()
      open(env, { batchEnabled: false })
      env.nextSeq.mockImplementationOnce(() => Promise.resolve(1))
      env.nextSeq.mockImplementationOnce(() => Promise.reject(new Error('redis down')))
      env.nextSeq.mockImplementation(
        (() => {
          let seq = 1
          return () => Promise.resolve(++seq)
        })()
      )

      env.client.emit(message(incoming('c', 10)))
      env.client.emit(message(incoming('a', 30)))
      env.client.emit(message(incoming('b', 20)))
      await advance(OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['message:a'])
      expect(env.messages.rows.get('b')?.emittedAt).toBeNull()

      await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['message:a', 'message:b', 'message:c'])
      expect([...env.messages.rows.values()].every(row => row.emittedAt !== null)).toBe(true)
    })

    it('publishes late messages as they come when ordering is off', async () => {
      const env = environment()
      open(env, { orderingEnabled: false })

      env.client.emit(message(incoming('b', 10)))
      env.client.emit(message(incoming('a', 20)))
      await advance(0)

      expect(names(env)).toEqual(['message:b', 'message:a'])
      expect(env.client.callsOf('fetchMessages')).toEqual([])
    })
  })

  describe('events about a held message', () => {
    it('publishes an ack, an edit, a reaction and a revoke right behind the message', async () => {
      const env = environment()
      open(env)
      const held = incoming('held', 10)

      env.client.emit(message(held))
      env.client.emit(ack(held, 3))
      env.client.emit({
        event: 'message_edit',
        data: { message: held, newBody: 'b', prevBody: 'a' }
      })
      env.client.emit({
        event: 'message_reaction',
        data: {
          id: 'r1',
          orphan: 0,
          timestamp: 1,
          reaction: '👍',
          read: false,
          msgId: 'held',
          senderId: CHAT
        }
      })
      env.client.emit({ event: 'message_revoke_everyone', data: { message: held } })
      env.client.emit({ event: 'message_revoke_me', data: held })
      await advance(0)
      expect(env.published).toEqual([])
      await advance(OPTIONS.order.windowMs)

      expect(env.published.map(envelope => envelope.event)).toEqual([
        'message',
        'message_ack',
        'message_edit',
        'message_reaction',
        'message_revoke_everyone',
        'message_revoke_me'
      ])
    })

    it('publishes the twin event of a held message behind it', async () => {
      const env = environment()
      open(env)
      const held = incoming('held', 10)

      env.client.emit(created(held))
      env.client.emit(message(held))
      await advance(OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['message_create:held', 'message:held'])
    })

    it('publishes the events of a message that is not held without waiting', async () => {
      const env = environment()
      open(env)
      const sent = incoming('a', 0, { fromMe: true })

      env.client.emit(created(sent))
      env.client.emit(ack(sent, 2))
      await advance(0)

      expect(env.published.map(envelope => envelope.event)).toEqual([
        'message_create',
        'message_ack'
      ])
    })

    it('drops an event about a held message that fails to publish, and counts it', async () => {
      const env = environment()
      open(env)
      const held = incoming('held', 10)
      env.client.emit(message(held))
      env.client.emit(ack(held, 3))
      await advance(0)
      // Stamps: the message gets 1; the ack fails
      env.nextSeq.mockImplementationOnce(() => Promise.resolve(1))
      env.nextSeq.mockImplementationOnce(() => Promise.reject(new Error('redis down')))
      await advance(OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['message:held'])
      expect(await countOf(env, 'publish')).toBe(1)
      expect(env.messages.rows.get('held')?.emittedAt).not.toBeNull()
    })
  })

  describe('events that arrive while a batch is being published', () => {
    it('publishes an ack that attaches to a message while its batch goes out, right behind it', async () => {
      const env = environment()
      let seq = 0
      env.nextSeq.mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve(++seq), 100))
      )
      open(env)
      const held = incoming('held', 10)

      env.client.emit(message(held))
      await advance(OPTIONS.order.windowMs + 50)
      // The message is out of the buffer's snapshot but its batch is still being published
      env.client.emit(ack(held, 3))
      await advance(2000)

      expect(names(env)).toEqual(['message:held', 'message_ack:held'])
      expect(seqs(env)).toEqual([1, 2])
    })
  })

  describe('closing while work is queued', () => {
    // The first stamp waits, so what comes after it is still queued when the pipeline closes
    function blockFirstStamp(env: Env): () => void {
      let release: () => void = () => undefined
      env.nextSeq.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () => resolve(1)
          })
      )
      return () => release()
    }

    it('does not publish a direct event queued behind the stamp that was running', async () => {
      const env = environment()
      const unblock = blockFirstStamp(env)
      const pipeline = open(env)
      env.client.emit({ event: 'change_state', data: { state: 'CONNECTED' } })
      env.client.emit(message(incoming('queued', 0)))
      await advance(0)

      const closing = pipeline.close()
      unblock()
      await closing

      expect(env.published.map(envelope => envelope.event)).toEqual(['change_state'])
      expect(env.messages.rows.get('queued')?.emittedAt).toBeNull()
    })

    it('does not publish a batch queued behind the stamp that was running', async () => {
      const env = environment()
      const unblock = blockFirstStamp(env)
      const pipeline = open(env)
      env.client.emit({ event: 'change_state', data: { state: 'CONNECTED' } })
      env.client.emit(message(incoming('held', 10)))
      await advance(OPTIONS.order.windowMs)

      const closing = pipeline.close()
      unblock()
      await closing

      expect(env.published.map(envelope => envelope.event)).toEqual(['change_state'])
      expect(env.messages.rows.get('held')?.emittedAt).toBeNull()
    })

    it('drops an event that was accepted but not yet handled', async () => {
      const env = environment()
      const pipeline = open(env)

      env.client.emit(message(incoming('a', 0)))
      await pipeline.close()
      await advance(0)

      expect(env.published).toEqual([])
      expect(env.messages.rows.size).toBe(0)
    })
  })

  describe('crash recovery', () => {
    it('publishes in order, on the next ready, what a crashed process held', async () => {
      const env = environment()
      const crashed = open(env)
      env.client.emit({ event: 'authenticated', data: {} })
      env.client.emit(message(incoming('third', 10)))
      env.client.emit(message(incoming('first', 30)))
      env.client.emit(message(incoming('second', 20)))
      await advance(0)
      // The process dies while the buffer holds them: nothing was published, everything is stored
      await crashed.close()
      expect(names(env)).toEqual(['authenticated:'])
      expect([...env.messages.rows.values()].map(row => row.emittedAt)).toEqual([null, null, null])

      const restarted = environment(env)
      open(restarted)
      restarted.client.emit({ event: 'ready', data: {} })
      // WhatsApp delivers one of them again: Redis still remembers it, so only the database sends it
      restarted.client.emit(message(incoming('first', 30)))
      await advance(OPTIONS.order.windowMs)

      expect(names(restarted)).toEqual([
        'ready:',
        'message:first',
        'message:second',
        'message:third',
        'message_batch:'
      ])
      // The counter went on from the process that crashed
      expect(seqs(restarted)).toEqual([2, 3, 4, 5, 6])
      expect([...env.messages.rows.values()].every(row => row.emittedAt !== null)).toBe(true)
    })

    it('does not publish again what was published, nor the messages of the session itself', async () => {
      const env = environment()
      const row = (id: string, overrides: Partial<Row>): Row => ({
        ...incomingRow(id),
        ...overrides
      })
      env.messages.rows.set('done', row('done', { emittedAt: new Date() }))
      env.messages.rows.set('mine', row('mine', { direction: 'out', fromMe: true }))
      env.messages.rows.set('pending', row('pending', {}))
      open(env)

      env.client.emit({ event: 'ready', data: {} })
      await advance(OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['ready:', 'message:pending'])
    })

    it('recovers again on every ready without repeating a message that is still held', async () => {
      const env = environment()
      open(env)
      env.client.emit(message(incoming('a', 10)))
      env.client.emit({ event: 'ready', data: {} })
      await advance(0)
      env.client.emit({ event: 'ready', data: {} })
      await advance(OPTIONS.order.windowMs)

      expect(env.published.filter(envelope => envelope.event === 'message')).toHaveLength(1)
    })

    it('does not publish twice a message whose direct publish is still in flight', async () => {
      const env = environment()
      let release: () => void = () => undefined
      env.nextSeq.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () => resolve(1)
          })
      )
      open(env)

      env.client.emit(message(incoming('a', 0)))
      env.client.emit({ event: 'ready', data: {} })
      await advance(0)
      release()
      await advance(OPTIONS.order.windowMs)

      expect(env.published.filter(envelope => envelope.event === 'message')).toHaveLength(1)
    })

    it('keeps handling events while a recovery waits for a publish in flight', async () => {
      const env = environment()
      let release: () => void = () => undefined
      env.nextSeq.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () => resolve(1)
          })
      )
      open(env)

      env.client.emit(message(incoming('a', 0)))
      env.client.emit({ event: 'ready', data: {} })
      env.client.emit(message(incoming('b', 0)))
      await advance(0)
      // `a` is still being stamped, and `b` was already stored behind the ready
      expect(env.messages.rows.has('b')).toBe(true)
      release()
      await advance(OPTIONS.order.windowMs)

      expect(names(env).filter(name => name.startsWith('message:'))).toEqual([
        'message:a',
        'message:b'
      ])
    })

    it('publishes the stored messages in order, one by one, when ordering is off', async () => {
      const env = environment()
      env.messages.rows.set('b', { ...incomingRow('b'), sentAt: new Date(NOW.getTime() - 5000) })
      env.messages.rows.set('a', { ...incomingRow('a'), sentAt: new Date(NOW.getTime() - 9000) })
      open(env, { orderingEnabled: false })

      env.client.emit({ event: 'ready', data: {} })
      await advance(0)

      expect(names(env)).toEqual(['ready:', 'message:a', 'message:b'])
    })

    it('skips, and counts, a stored message that no longer fits the DTO', async () => {
      const env = environment()
      env.messages.rows.set('bad', { ...incomingRow('bad'), dto: { id: 'bad' } })
      env.messages.rows.set('good', incomingRow('good'))
      open(env)

      env.client.emit({ event: 'ready', data: {} })
      await advance(OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['ready:', 'message:good'])
      expect(await countOf(env, 'replay')).toBe(1)
    })

    it('counts a recovery that cannot read the table', async () => {
      const env = environment()
      jest.spyOn(env.messages, 'listUnemittedChats').mockRejectedValue(new Error('db down'))
      open(env)

      env.client.emit({ event: 'ready', data: {} })
      await advance(0)

      expect(names(env)).toEqual(['ready:'])
      expect(await countOf(env, 'replay')).toBe(1)
    })
  })

  describe('a backlog larger than one read', () => {
    const PAGED = { order: { ...OPTIONS.order, maxMessages: 2 } }

    // Held rows of an earlier process, `ids` oldest first
    function backlog(env: Env, ids: string[], chatId = CHAT): void {
      ids.forEach((id, index) => {
        const data = incoming(id, 600 - index * 10, { chatId })
        env.messages.rows.set(id, incomingRow(id, data))
      })
    }

    // A stamp that waits until it is let through, to look at the pipeline halfway through a backlog
    function gatedSeq(env: Env): () => void {
      let open: () => void = () => undefined
      const gate = new Promise<void>(resolve => {
        open = resolve
      })
      env.nextSeq.mockImplementation(async () => {
        await gate
        return ++env.counter.seq
      })
      return open
    }

    const ready = (env: Env): void => env.client.emit({ event: 'ready', data: {} })
    const published = (env: Env): string[] =>
      names(env).filter(name => name !== 'ready:' && name !== 'message_batch:')
    const unemitted = (env: Env): string[] =>
      [...env.messages.rows.values()].filter(row => row.emittedAt === null).map(row => row.id)

    it('publishes all of it in order, reading no more than a page and one row at a time', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      const reads = jest.spyOn(env.messages, 'listUnemitted')
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.order.windowMs * 3)

      expect(published(env)).toEqual(['a', 'b', 'c', 'd', 'e'].map(id => `message:${id}`))
      expect(unemitted(env)).toEqual([])
      expect(reads.mock.calls.length).toBeGreaterThan(1)
      for (const [query] of reads.mock.calls) expect(query.limit).toBeLessThanOrEqual(3)
    })

    it('does not hold more than a page of it while the first one cannot go out', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      const reads = jest.spyOn(env.messages, 'listUnemitted')
      const release = gatedSeq(env)
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.order.windowMs * 3)
      expect(reads).toHaveBeenCalledTimes(1)

      release()
      await advance(OPTIONS.order.windowMs * 3)
      expect(unemitted(env)).toEqual([])
    })

    it('reaches every chat, a page of rows at a time', async () => {
      const env = environment()
      const chats = [1, 2, 3, 4, 5].map(n => `52155000001${n}@c.us`)
      chats.forEach((chatId, index) => backlog(env, [`m${index}`], chatId))
      const release = gatedSeq(env)
      const reads = jest.spyOn(env.messages, 'listUnemitted')
      open(env, PAGED)

      ready(env)
      await advance(0)
      expect(reads).toHaveBeenCalledTimes(2)

      release()
      await advance(OPTIONS.order.windowMs * 5)
      expect(published(env).sort()).toEqual(chats.map((_, index) => `message:m${index}`))
      expect(unemitted(env)).toEqual([])
    })

    it.each([true, false])(
      'keeps a live message behind the older ones not read yet (ordering %s)',
      async orderingEnabled => {
        const env = environment()
        backlog(env, ['a', 'b', 'c', 'd', 'e'])
        const release = gatedSeq(env)
        open(env, { ...PAGED, orderingEnabled })

        ready(env)
        await advance(0)
        env.client.emit(message(incoming('live', 0)))
        await advance(0)
        release()
        await advance(OPTIONS.order.windowMs * 5)

        expect(published(env)).toEqual(['a', 'b', 'c', 'd', 'e', 'live'].map(id => `message:${id}`))
        expect(unemitted(env)).toEqual([])
      }
    )

    it.each([true, false])(
      'publishes the twin and the events of a message not read yet behind it (ordering %s)',
      async orderingEnabled => {
        const env = environment()
        backlog(env, ['a', 'b', 'c', 'd', 'e'])
        const release = gatedSeq(env)
        open(env, { ...PAGED, orderingEnabled })

        ready(env)
        await advance(0)
        const live = incoming('live', 0)
        env.client.emit(created(live))
        env.client.emit(message(live))
        env.client.emit(ack(incoming('e', 560), 3))
        await advance(0)
        release()
        await advance(OPTIONS.order.windowMs * 5)

        const order = names(env).filter(name => name !== 'ready:' && name !== 'message_batch:')
        expect(order.indexOf('message_ack:e')).toBeGreaterThan(order.indexOf('message:e'))
        expect(order.indexOf('message_create:live')).toBe(order.indexOf('message:live') + 1)
        expect(order.filter(name => name.endsWith(':live'))).toHaveLength(2)
      }
    )

    it('does not make a chat without a backlog wait for it', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      let reads = 0
      const original = env.messages.listUnemitted.bind(env.messages)
      // The second page never comes back
      jest.spyOn(env.messages, 'listUnemitted').mockImplementation(query => {
        reads += 1
        return reads === 1 ? original(query) : new Promise<Row[]>(() => undefined)
      })
      const pipeline = open(env, PAGED)
      pipelines = pipelines.filter(other => other !== pipeline)

      ready(env)
      await advance(0)
      expect(published(env)).toEqual(['message:a', 'message:b'])
      pipeline.halt()
    })

    it('loses nothing and keeps the order when a stamp fails halfway', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      let calls = 0
      env.nextSeq.mockImplementation(() => {
        calls += 1
        return calls === 4 ? Promise.reject(new Error('redis down')) : Promise.resolve(calls)
      })
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.order.windowMs)
      env.client.emit(message(incoming('live', 0)))
      await advance(OPTIONS.replayDelayMs * 3 + OPTIONS.order.windowMs * 5)

      expect(published(env)).toEqual(['a', 'b', 'c', 'd', 'e', 'live'].map(id => `message:${id}`))
      expect(unemitted(env)).toEqual([])
    })

    it('goes on after a page that cannot be read', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      const original = env.messages.listUnemitted.bind(env.messages)
      let reads = 0
      jest.spyOn(env.messages, 'listUnemitted').mockImplementation(query => {
        reads += 1
        return reads === 2 ? Promise.reject(new Error('db down')) : original(query)
      })
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs * 5)

      expect(published(env)).toEqual(['a', 'b', 'c', 'd', 'e'].map(id => `message:${id}`))
      expect(await countOf(env, 'replay')).toBe(1)
    })

    it('does not publish a page again while it cannot be marked, and goes on once it can', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      const mark = jest.spyOn(env.messages, 'markEmitted').mockRejectedValue(new Error('read only'))
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.maxReplayDelayMs * 3)
      expect(published(env)).toEqual(['message:a', 'message:b'])

      mark.mockRestore()
      await advance(OPTIONS.maxReplayDelayMs + OPTIONS.order.windowMs * 5)

      expect(published(env)).toEqual(['a', 'b', 'c', 'd', 'e'].map(id => `message:${id}`))
      expect(unemitted(env)).toEqual([])
    })

    it('waits instead of spinning when a page that went out stays in the table', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      // The update reports success and changes nothing
      const mark = jest.spyOn(env.messages, 'markEmitted').mockResolvedValue(0)
      const reads = jest.spyOn(env.messages, 'listUnemitted')
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.order.windowMs)
      expect(published(env)).toEqual(['message:a', 'message:b'])
      expect(reads.mock.calls.length).toBeLessThanOrEqual(2)

      mark.mockRestore()
      await advance(OPTIONS.maxReplayDelayMs + OPTIONS.order.windowMs * 5)
      expect(unemitted(env)).toEqual([])
    })

    it.each(['message_ack', 'message_create'] as const)(
      'publishes at once a %s about a message that went out but could not be marked',
      async name => {
        const env = environment()
        backlog(env, ['a', 'b', 'c', 'd', 'e'])
        const mark = jest
          .spyOn(env.messages, 'markEmitted')
          .mockRejectedValue(new Error('read only'))
        open(env, PAGED)
        ready(env)
        await advance(OPTIONS.order.windowMs)

        const a = incoming('a', 600)
        env.client.emit(name === 'message_ack' ? ack(a, 3) : created(a))
        // The twin of a late message goes through the window of the buffer
        await advance(OPTIONS.order.windowMs)

        expect(names(env)).toContain(`${name}:a`)
        mark.mockRestore()
      }
    )

    it('marks again what could not be marked, with no other event', async () => {
      const env = environment()
      backlog(env, ['a'])
      jest.spyOn(env.messages, 'markEmitted').mockRejectedValueOnce(new Error('read only'))
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)

      expect(unemitted(env)).toEqual([])
      expect(published(env)).toEqual(['message:a'])
    })

    it('tries the recovery again when the chats cannot be listed', async () => {
      const env = environment()
      backlog(env, ['a', 'b'])
      jest.spyOn(env.messages, 'listUnemittedChats').mockRejectedValueOnce(new Error('db down'))
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs * 3)

      expect(published(env)).toEqual(['message:a', 'message:b'])
    })

    it('waits for the unreadable rows of a page to be marked before it reads on', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      for (const id of ['a', 'b']) {
        const row = env.messages.rows.get(id)
        if (row) row.dto = { id }
      }
      const mark = env.messages.markEmitted.bind(env.messages)
      jest.spyOn(env.messages, 'markEmitted').mockImplementation(async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 100))
        return mark(...args)
      })
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.order.windowMs * 2)

      expect(published(env)).toEqual(['message:c', 'message:d', 'message:e'])
    })

    it('does not cut the burst of a chat to fill what another left of a page', async () => {
      const env = environment()
      backlog(env, ['x'], OTHER_CHAT)
      backlog(env, ['a', 'b'])
      jest.spyOn(env.messages, 'listUnemittedChats').mockResolvedValue([OTHER_CHAT, CHAT])
      open(env, PAGED)

      ready(env)
      await advance(OPTIONS.order.windowMs * 5)

      const batches = env.published.filter(envelope => envelope.event === 'message_batch')
      expect(batches.map(envelope => (envelope.data as { count: number }).count)).toEqual([2])
    })

    it('does not read a chat in the page during which it failed', async () => {
      const env = environment()
      backlog(env, ['x'], OTHER_CHAT)
      let release: () => void = () => undefined
      const original = env.messages.listUnemitted.bind(env.messages)
      const reads: (string | undefined)[] = []
      jest.spyOn(env.messages, 'listUnemitted').mockImplementation(async query => {
        reads.push(query.chatId)
        if (query.chatId === OTHER_CHAT) {
          await new Promise<void>(resolve => {
            release = resolve
          })
        }
        return original(query)
      })
      jest.spyOn(env.messages, 'listUnemittedChats').mockResolvedValue([OTHER_CHAT, CHAT])
      // `ready` goes out, the burst does not
      env.nextSeq.mockImplementationOnce(() => Promise.resolve(1))
      env.nextSeq.mockImplementationOnce(() => Promise.reject(new Error('redis down')))
      open(env, PAGED)

      // A burst of the other chat is held already, and fails while the first page waits for its read
      env.client.emit(message(incoming('held', 10)))
      env.client.emit({ event: 'ready', data: {} })
      await advance(OPTIONS.order.windowMs)
      release()
      await advance(0)

      expect(reads).toEqual([OTHER_CHAT])
    })

    it('publishes both names once when a page reads a message between its two events', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c'])
      const release = gatedSeq(env)
      open(env, PAGED)
      ready(env)
      await advance(0)
      const live = incoming('live', 0)
      env.client.emit(created(live))
      await advance(0)
      // Let the pages go on until the one that holds `live` waits for its window
      const original = env.messages.listUnemitted.bind(env.messages)
      jest.spyOn(env.messages, 'listUnemitted').mockImplementation(async query => {
        const rows = await original(query)
        if (rows.some(row => row.id === 'live')) env.client.emit(message(live))
        return rows
      })
      release()
      await advance(OPTIONS.order.windowMs * 5)

      expect(
        names(env)
          .filter(name => name.endsWith(':live'))
          .sort()
      ).toEqual(['message:live', 'message_create:live'])
    })

    it('stops keeping events about unread messages once it holds too many', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c'])
      const release = gatedSeq(env)
      open(env, PAGED)
      ready(env)
      await advance(0)
      for (let n = 0; n < MAX_WAITING_EVENTS + 5; n++) {
        env.client.emit(ack(incoming('c', 580), n))
      }
      await advance(0)
      release()
      await advance(OPTIONS.order.windowMs * 5)

      const order = names(env)
      const at = order.indexOf('message:c')
      expect(order.slice(0, at).filter(name => name === 'message_ack:c')).toHaveLength(5)
      expect(order.slice(at).filter(name => name === 'message_ack:c')).toHaveLength(
        MAX_WAITING_EVENTS
      )
    })

    it('keeps the reason of a reconciled message that waits behind it', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c'])
      const release = gatedSeq(env)
      const pipeline = open(env, PAGED)

      ready(env)
      await advance(0)
      const admitted = pipeline.reconcile([incoming('missed', 100)])
      await advance(0)
      release()
      await advance(OPTIONS.order.windowMs * 5)

      await expect(admitted).resolves.toBe(1)
      expect(published(env)).toEqual(['a', 'b', 'c', 'missed'].map(id => `message:${id}`))
      const last = env.published.filter(envelope => envelope.event === 'message_batch').at(-1)
      expect(last?.data).toMatchObject({ reason: 'reconcile' })
    })

    it('leaves what it did not publish for the next start when it is closed halfway', async () => {
      const env = environment()
      backlog(env, ['a', 'b', 'c', 'd', 'e'])
      const release = gatedSeq(env)
      const first = open(env, PAGED)
      ready(env)
      await advance(0)
      const closing = first.close()
      release()
      await closing
      await advance(OPTIONS.maxReplayDelayMs)
      const before = published(env)
      expect(unemitted(env).length).toBeGreaterThanOrEqual(3)

      const next = environment(env)
      open(next, PAGED)
      ready(next)
      await advance(OPTIONS.order.windowMs * 5)

      expect([...before, ...published(next)]).toEqual(
        ['a', 'b', 'c', 'd', 'e'].map(id => `message:${id}`)
      )
    })

    it('replays a held message with the ack it reached meanwhile', async () => {
      const env = environment()
      const first = open(env)
      const held = incoming('a', 10, { ack: 1 })
      env.client.emit(message(held))
      env.client.emit(ack(held, 3))
      await advance(0)
      await first.close()

      const next = environment(env)
      open(next)
      ready(next)
      await advance(OPTIONS.order.windowMs)

      const replayed = next.published.find(envelope => envelope.event === 'message')
      expect(replayed?.data).toMatchObject({ id: 'a', ack: 3 })
    })
  })

  describe('a failure while publishing', () => {
    it('publishes the rest of the batch in order after the replay, without repeating what went out', async () => {
      const env = environment()
      open(env)
      // First stamp works, then Redis fails once
      env.nextSeq.mockImplementationOnce(() => Promise.resolve(1))
      env.nextSeq.mockImplementationOnce(() => Promise.reject(new Error('redis down')))
      env.nextSeq.mockImplementation(
        (() => {
          let seq = 1
          return () => Promise.resolve(++seq)
        })()
      )

      env.client.emit(message(incoming('c', 10)))
      env.client.emit(message(incoming('a', 30)))
      env.client.emit(message(incoming('b', 20)))
      await advance(OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['message:a'])
      expect(env.messages.rows.get('a')?.emittedAt).not.toBeNull()
      expect(env.messages.rows.get('b')?.emittedAt).toBeNull()
      expect(await countOf(env, 'publish')).toBe(1)

      await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)

      // The remainder is a burst of its own, so it comes with its summary
      expect(names(env)).toEqual(['message:a', 'message:b', 'message:c', 'message_batch:'])
      expect(seqs(env)).toEqual([1, 2, 3, 4])
      expect([...env.messages.rows.values()].every(row => row.emittedAt !== null)).toBe(true)
    })

    it('replays only the chat that failed', async () => {
      const env = environment()
      open(env)
      env.nextSeq.mockImplementationOnce(() => Promise.reject(new Error('redis down')))
      env.nextSeq.mockImplementation(
        (() => {
          let seq = 0
          return () => Promise.resolve(++seq)
        })()
      )

      env.client.emit(message(incoming('x', 10)))
      await advance(OPTIONS.order.windowMs)
      expect(env.published).toEqual([])
      const spy = jest.spyOn(env.messages, 'listUnemitted')
      await advance(OPTIONS.replayDelayMs)

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: SESSION, chatId: CHAT })
      )
      await advance(OPTIONS.order.windowMs)
      expect(names(env)).toEqual(['message:x'])
    })

    it('keeps retrying while Redis is down, with a single timer per chat', async () => {
      const env = environment()
      open(env)
      env.nextSeq.mockRejectedValue(new Error('redis down'))

      env.client.emit(message(incoming('x', 0)))
      env.client.emit(message(incoming('y', 0)))
      await advance(0)
      expect(pipelineTimers()).toBe(1)

      await advance(OPTIONS.replayDelayMs * 3 + OPTIONS.order.windowMs * 3)

      expect(env.published).toEqual([])
      expect(env.messages.rows.get('x')?.emittedAt).toBeNull()

      env.nextSeq.mockImplementation(
        (() => {
          let seq = 0
          return () => Promise.resolve(++seq)
        })()
      )
      await advance(OPTIONS.maxReplayDelayMs + OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['message:x', 'message:y', 'message_batch:'])
    })

    it('waits twice as long after every failed replay, up to a maximum', async () => {
      const env = environment()
      open(env)
      env.nextSeq.mockRejectedValue(new Error('redis down'))
      const spy = jest.spyOn(env.messages, 'listUnemitted')
      const calledAt: number[] = []
      spy.mockImplementation((...args) => {
        calledAt.push(Date.now())
        return MemoryMessages.prototype.listUnemitted.apply(env.messages, args)
      })

      env.client.emit(message(incoming('x', 0)))
      await advance(OPTIONS.maxReplayDelayMs * 10)

      const gaps = calledAt.slice(1, 6).map((at, index) => at - (calledAt[index] ?? 0))
      // Each gap is the wait plus the debounce of the buffer that holds the replayed message
      const window = OPTIONS.order.windowMs
      expect(gaps).toEqual([
        10_000 + window,
        20_000 + window,
        40_000 + window,
        60_000 + window,
        60_000 + window
      ])
    })

    it('logs a failing stage once per interval and counts every failure', async () => {
      const env = environment()
      open(env)
      env.nextSeq.mockRejectedValue(new Error('redis down'))

      for (let n = 0; n < 5; n++) env.client.emit({ event: 'ready', data: {} })
      await advance(0)
      expect(await countOf(env, 'publish')).toBe(5)
      const logged = (): number =>
        (errorLog.mock.calls as unknown[][]).filter(call => String(call[0]).includes('publish'))
          .length
      expect(logged()).toBe(1)

      await advance(10_000)
      env.client.emit({ event: 'ready', data: {} })
      await advance(0)

      expect(logged()).toBe(2)
    })

    it('includes in the batch of the rest of a burst the messages that went out before the failure', async () => {
      const env = environment()
      open(env)
      let calls = 0
      env.nextSeq.mockImplementation(() => {
        calls += 1
        return calls === 2 ? Promise.reject(new Error('redis down')) : Promise.resolve(calls)
      })

      env.client.emit(message(incoming('c', 10)))
      env.client.emit(message(incoming('a', 30)))
      env.client.emit(message(incoming('b', 20)))
      await advance(OPTIONS.order.windowMs)
      expect(names(env)).toEqual(['message:a'])
      await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)

      const batch = env.published.find(envelope => envelope.event === 'message_batch')
      expect((batch?.data as { messages: MessageDto[] }).messages.map(m => m.id)).toEqual([
        'a',
        'b',
        'c'
      ])
      expect(batch?.data).toMatchObject({ count: 3, reason: 'burst' })
    })

    it('tries the replay again when the table cannot be read', async () => {
      const env = environment()
      open(env)
      env.nextSeq.mockRejectedValueOnce(new Error('redis down'))
      env.client.emit(message(incoming('x', 0)))
      await advance(0)
      const spy = jest
        .spyOn(env.messages, 'listUnemitted')
        .mockRejectedValueOnce(new Error('db down'))

      await advance(OPTIONS.replayDelayMs)
      expect(await countOf(env, 'replay')).toBe(1)
      // The second attempt waits twice as long
      await advance(OPTIONS.replayDelayMs * 2 + OPTIONS.order.windowMs)

      expect(spy).toHaveBeenCalledTimes(2)
      expect(names(env)).toEqual(['message:x'])
    })

    it('does not replay a chat after the pipeline closed', async () => {
      const env = environment()
      const pipeline = open(env)
      env.nextSeq.mockRejectedValueOnce(new Error('redis down'))
      env.client.emit(message(incoming('x', 0)))
      await advance(0)

      await pipeline.close()
      await advance(OPTIONS.replayDelayMs * 2)

      expect(env.published).toEqual([])
      expect(pipelineTimers()).toBe(0)
    })

    it('does not replay for the summary of a batch that fails after its messages went out', async () => {
      const env = environment()
      open(env)
      let seq = 0
      env.nextSeq.mockImplementation(() => {
        seq += 1
        return seq === 3 ? Promise.reject(new Error('redis down')) : Promise.resolve(seq)
      })

      env.client.emit(message(incoming('b', 10)))
      env.client.emit(message(incoming('a', 20)))
      await advance(OPTIONS.order.windowMs + OPTIONS.replayDelayMs * 2)

      expect(names(env)).toEqual(['message:a', 'message:b'])
      expect(pipelineTimers()).toBe(0)
    })

    it('leaves a message stored and unpublished when it fails outside the buffer, and replays it', async () => {
      const env = environment()
      open(env)
      env.nextSeq.mockRejectedValueOnce(new Error('redis down'))

      env.client.emit(message(incoming('x', 0)))
      await advance(0)
      expect(env.messages.rows.get('x')?.emittedAt).toBeNull()
      await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)

      expect(names(env)).toEqual(['message:x'])
    })

    it('counts a failure to mark as emitted without replaying', async () => {
      const env = environment()
      open(env)
      jest.spyOn(env.messages, 'markEmitted').mockRejectedValue(new Error('db down'))

      env.client.emit(message(incoming('x', 0)))
      await advance(OPTIONS.replayDelayMs * 2)

      expect(names(env)).toEqual(['message:x'])
      // The publish's own mark and the one retry of it that fits in this time
      expect(await countOf(env, 'store')).toBe(2)
    })
  })

  describe('flush', () => {
    it('publishes what the buffer holds, sorted and marked as emitted, without waiting for its window', async () => {
      const env = environment()
      const pipeline = open(env)
      env.client.emit(message(incoming('c', 10)))
      env.client.emit(message(incoming('a', 30)))
      env.client.emit(message(incoming('b', 20)))
      await advance(0)
      expect(env.published).toEqual([])

      await pipeline.flush()

      expect(
        env.published.filter(envelope => envelope.event === 'message').map(e => e.data.id)
      ).toEqual(['a', 'b', 'c'])
      expect(env.messages.rows.get('a')?.emittedAt).not.toBeNull()
      expect(env.messages.rows.get('c')?.emittedAt).not.toBeNull()
    })

    it('publishes no incoming message once halted: it stays stored for the next start', async () => {
      const env = environment()
      const pipeline = open(env)
      env.client.emit(message(incoming('held', 10)))
      await advance(0)

      pipeline.halt()
      env.client.emit(message(incoming('after', 0)))
      await advance(OPTIONS.order.maxHoldMs * 2)

      expect(env.published.filter(envelope => envelope.event === 'message')).toEqual([])
      expect(env.messages.rows.get('held')?.emittedAt).toBeNull()
      expect(env.messages.rows.get('after')?.emittedAt).toBeNull()
    })

    it('leaves nothing for close to drop, and a closed pipeline flushes nothing', async () => {
      const env = environment()
      const pipeline = open(env)
      env.client.emit(message(incoming('a', 10)))
      await advance(0)
      await pipeline.flush()
      const published = env.published.length

      await pipeline.close()
      await pipeline.flush()

      expect(env.published).toHaveLength(published)
    })
  })

  describe('close', () => {
    it('drops what the buffer holds and publishes nothing afterwards', async () => {
      const env = environment()
      const pipeline = open(env)
      env.client.emit(message(incoming('a', 10)))
      await advance(0)

      await pipeline.close()
      await advance(OPTIONS.order.maxHoldMs * 2)

      expect(env.published).toEqual([])
      expect(env.messages.rows.get('a')?.emittedAt).toBeNull()
    })

    it('waits for the work in flight', async () => {
      const env = environment()
      let release: () => void = () => undefined
      env.nextSeq.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            release = () => resolve(1)
          })
      )
      const pipeline = open(env)
      env.client.emit({ event: 'ready', data: {} })
      await advance(0)

      let closed = false
      const closing = pipeline.close().then(() => {
        closed = true
      })
      await advance(0)
      expect(closed).toBe(false)
      release()
      await closing

      expect(closed).toBe(true)
    })
  })
})

describe('SessionEventPipeline (review findings)', () => {
  it('waits for a batch being published on close, and stops emitting after it', async () => {
    const env = environment()
    let unblock: () => void = () => undefined
    let calls = 0
    env.nextSeq.mockImplementation(() => {
      calls += 1
      if (calls !== 2) return Promise.resolve(calls)
      return new Promise(resolve => {
        unblock = () => resolve(calls)
      })
    })
    const pipeline = open(env)
    env.client.emit(message(incoming('c', 10)))
    env.client.emit(message(incoming('b', 20)))
    env.client.emit(message(incoming('a', 30)))
    await advance(OPTIONS.order.windowMs)

    let closed = false
    const closing = pipeline.close().then(() => {
      closed = true
    })
    await advance(0)
    expect(closed).toBe(false)
    unblock()
    await closing

    expect(names(env)).toEqual(['message:a', 'message:b'])
    expect(env.messages.rows.get('c')?.emittedAt).toBeNull()
    expect(env.messages.rows.get('b')?.emittedAt).not.toBeNull()
  })

  it('does not publish again a message whose batch finished while a recovery was reading', async () => {
    const env = environment()
    open(env)
    let gate: () => void = () => undefined
    const original = env.messages.listUnemitted.bind(env.messages)
    jest.spyOn(env.messages, 'listUnemitted').mockImplementationOnce(async (...args) => {
      const snapshot = await original(...args)
      await new Promise<void>(resolve => {
        gate = resolve
      })
      return snapshot
    })

    env.client.emit(message(incoming('a', 10)))
    env.client.emit({ event: 'ready', data: {} })
    await advance(0)
    // The recovery read `a` as unpublished, then the batch of `a` went out and was marked
    await advance(OPTIONS.order.windowMs)
    gate()
    await advance(OPTIONS.order.windowMs * 3)

    expect(names(env).filter(name => name === 'message:a')).toHaveLength(1)
  })

  it('lets go of the dedupe claim when the message could not be stored', async () => {
    const env = environment()
    env.messages.failUpsert = true
    open(env)

    env.client.emit(message(incoming('a', 0)))
    await advance(0)

    expect(env.unclaim).toHaveBeenCalledWith(`dedupe:${SESSION}:message:a`)
  })

  it('keeps the claim when the message was stored', async () => {
    const env = environment()
    open(env)

    env.client.emit(message(incoming('a', 0)))
    await advance(0)

    expect(env.unclaim).not.toHaveBeenCalled()
  })

  it('notes the activity of an incoming live message, not of our own or other events', async () => {
    const env = environment()
    open(env)

    env.client.emit(message(incoming('mine', 0, { fromMe: true })))
    env.client.emit({ event: 'ready', data: {} })
    await advance(0)
    expect(env.noteIncoming).not.toHaveBeenCalled()

    env.client.emit(message(incoming('a', 0)))
    await advance(0)
    expect(env.noteIncoming).toHaveBeenCalledTimes(1)
  })

  it('notes the time the sender wrote the message, so a backlog does not look like news', async () => {
    const env = environment()
    open(env)
    const backlog = incoming('old', 7200)

    env.client.emit(message(backlog))
    await advance(0)

    expect(env.noteIncoming).toHaveBeenCalledWith(new Date(backlog.sentAt))
  })

  it('does not note a message that could not be stored', async () => {
    const env = environment()
    env.messages.failUpsert = true
    open(env)

    env.client.emit(message(incoming('a', 0)))
    await advance(0)

    expect(env.noteIncoming).not.toHaveBeenCalled()
  })

  it('does not note a repeat of a message the dedupe dropped', async () => {
    const env = environment()
    open(env)

    env.client.emit(message(incoming('a', 0)))
    env.client.emit(message(incoming('a', 0)))
    await advance(0)

    expect(env.noteIncoming).toHaveBeenCalledTimes(1)
  })

  it('does not schedule a replay for an outgoing message that failed to publish', async () => {
    const env = environment()
    open(env)
    env.nextSeq.mockRejectedValueOnce(new Error('redis down'))

    env.client.emit(created(incoming('mine', 0, { fromMe: true })))
    await advance(0)

    expect(pipelineTimers()).toBe(0)
  })

  it('publishes the events about a message, and under its own name, when its batch is replayed', async () => {
    const env = environment()
    open(env)
    let calls = 0
    env.nextSeq.mockImplementation(() => {
      calls += 1
      return calls === 2 ? Promise.reject(new Error('redis down')) : Promise.resolve(calls)
    })
    const b = incoming('b', 20)

    env.client.emit(message(incoming('c', 10)))
    env.client.emit(message(incoming('a', 30)))
    env.client.emit(created(b))
    env.client.emit(ack(b, 3))
    await advance(OPTIONS.order.windowMs)
    await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)

    expect(names(env).filter(name => !name.startsWith('message_batch'))).toEqual([
      'message:a',
      'message_create:b',
      'message_ack:b',
      'message:c'
    ])
  })

  it('marks as emitted, and counts once, a stored message that no longer fits the DTO', async () => {
    const env = environment()
    env.messages.rows.set('bad', { ...incomingRow('bad'), dto: { id: 'bad' } })
    open(env)

    env.client.emit({ event: 'ready', data: {} })
    await advance(OPTIONS.order.windowMs)
    env.client.emit({ event: 'ready', data: {} })
    await advance(OPTIONS.order.windowMs)

    expect(env.messages.rows.get('bad')?.emittedAt).not.toBeNull()
    expect(await countOf(env, 'replay')).toBe(1)
  })

  it('keeps the stream going, and counts it, when handling an event throws', async () => {
    const env = environment()
    open(env)

    // An event without the data its type promises: the handling of it throws
    env.client.emit({ event: 'message_ack', data: {} } as unknown as ClientEvent)
    env.client.emit({ event: 'ready', data: {} })
    await advance(0)

    expect(names(env)).toEqual(['ready:'])
    expect(await countOf(env, 'event')).toBe(1)
  })

  it('counts a failure that is not an Error', async () => {
    const env = environment()
    env.claim.mockRejectedValue('redis says no')
    open(env)

    env.client.emit(message(incoming('a', 0)))
    await advance(0)

    expect(names(env)).toEqual(['message:a'])
    expect(await countOf(env, 'dedupe')).toBe(1)
    expect((errorLog.mock.calls as unknown[][]).flat().join(' ')).toContain('string')
  })

  it('keeps the earlier messages of a burst when its replay fails too', async () => {
    const env = environment()
    open(env)
    let calls = 0
    env.nextSeq.mockImplementation(() => {
      calls += 1
      // a goes out; then b fails; then the replay fails at once; then everything works
      return calls === 2 || calls === 3
        ? Promise.reject(new Error('redis down'))
        : Promise.resolve(calls)
    })

    env.client.emit(message(incoming('c', 10)))
    env.client.emit(message(incoming('b', 20)))
    env.client.emit(message(incoming('a', 30)))
    await advance(OPTIONS.order.windowMs)
    await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)
    await advance(OPTIONS.replayDelayMs * 2 + OPTIONS.order.windowMs)

    const batch = env.published.find(envelope => envelope.event === 'message_batch')
    expect((batch?.data as { messages: MessageDto[] }).messages.map(m => m.id)).toEqual([
      'a',
      'b',
      'c'
    ])
  })

  it('replays a failed publish when ordering is off', async () => {
    const env = environment()
    open(env, { orderingEnabled: false })
    env.nextSeq.mockRejectedValueOnce(new Error('redis down'))

    env.client.emit(message(incoming('x', 0)))
    await advance(0)
    expect(env.published).toEqual([])
    await advance(OPTIONS.replayDelayMs)

    expect(names(env)).toEqual(['message:x'])
    expect(env.messages.rows.get('x')?.emittedAt).not.toBeNull()
  })

  it('does not block the stream when the ack cannot be stored', async () => {
    const env = environment()
    open(env)
    const sent = incoming('a', 0, { fromMe: true })
    env.client.emit(created(sent))
    await advance(0)
    jest.spyOn(env.messages, 'updateAck').mockRejectedValueOnce(new Error('db down'))

    env.client.emit(ack(sent, 3))
    await advance(0)

    expect(env.published.map(envelope => envelope.event)).toEqual(['message_create', 'message_ack'])
    expect(await countOf(env, 'store')).toBe(1)
    expect(env.unclaim).toHaveBeenCalledWith(`dedupe:${SESSION}:message_ack:a:3`)
  })

  it('does not replay a failed batch made only of our own messages', async () => {
    const env = environment()
    open(env)
    env.nextSeq.mockRejectedValueOnce(new Error('redis down'))

    env.client.emit(created(incoming('mine', 10, { fromMe: true })))
    await advance(OPTIONS.order.windowMs)
    // `created` of a message that is late joins the buffer; its release fails
    expect(pipelineTimers()).toBe(0)
  })

  it('forgets the context of a burst that has nothing left to replay', async () => {
    const env = environment()
    open(env)
    let calls = 0
    env.nextSeq.mockImplementation(() => {
      calls += 1
      return calls === 2 ? Promise.reject(new Error('redis down')) : Promise.resolve(calls)
    })
    env.client.emit(message(incoming('b', 10)))
    env.client.emit(message(incoming('a', 20)))
    await advance(OPTIONS.order.windowMs)
    // Another process published the rest: the replay finds no row
    for (const row of env.messages.rows.values()) row.emittedAt = new Date()
    await advance(OPTIONS.replayDelayMs)

    // A later, unrelated burst of the chat does not list `a`
    env.client.emit(message(incoming('d', 10)))
    env.client.emit(message(incoming('c', 20)))
    await advance(OPTIONS.order.windowMs)

    const batch = env.published.filter(envelope => envelope.event === 'message_batch').at(-1)
    expect((batch?.data as { messages: MessageDto[] }).messages.map(m => m.id)).toEqual(['c', 'd'])
  })

  it('lists a message once in the batch even when it went out twice', async () => {
    const env = environment()
    open(env)
    let calls = 0
    env.nextSeq.mockImplementation(() => {
      calls += 1
      return calls === 3 ? Promise.reject(new Error('redis down')) : Promise.resolve(calls)
    })
    // a and b are out, but their rows stay unpublished, so the replay sends them again
    jest.spyOn(env.messages, 'markEmitted').mockRejectedValueOnce(new Error('db down'))

    env.client.emit(message(incoming('c', 10)))
    env.client.emit(message(incoming('b', 20)))
    env.client.emit(message(incoming('a', 30)))
    await advance(OPTIONS.order.windowMs)
    await advance(OPTIONS.replayDelayMs + OPTIONS.order.windowMs)

    const batch = env.published.find(envelope => envelope.event === 'message_batch')
    const data = batch?.data as { messages: MessageDto[]; count: number }
    expect(data.messages.map(m => m.id)).toEqual(['a', 'b', 'c'])
    expect(data.count).toBe(3)
  })
})

describe('SessionEventPipeline send policy', () => {
  it('shows an incoming message to the policy before it is published, then marks it handled', async () => {
    const env = environment()
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)

    expect(env.handleIncoming).toHaveBeenCalledWith(CHAT, 'text of a')
    expect(env.messages.rows.get('a')?.policyHandledAt).toEqual(NOW)
    expect(names(env)).toEqual(['message:a'])
  })

  it('publishes chat_suppressed ahead of the message when the policy suppressed the chat', async () => {
    const env = environment()
    env.handleIncoming.mockResolvedValue(true)
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(names(env)).toEqual(['chat_suppressed:', 'message:a'])
    expect(env.published[0]?.data).toEqual({ chatId: CHAT, reason: 'opt_out' })
  })

  it('does not show our own messages to the policy', async () => {
    const env = environment()
    open(env)

    env.client.emit(message(incoming('a', 1, { fromMe: true })))
    await advance(0)

    expect(env.handleIncoming).not.toHaveBeenCalled()
  })

  it('still publishes the message when the policy fails, and retries until it answers', async () => {
    const env = environment()
    env.handleIncoming.mockRejectedValueOnce(new Error('redis down'))
    env.handleIncoming.mockResolvedValue(true)
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(names(env)).toEqual(['message:a'])
    expect(env.messages.rows.get('a')?.policyHandledAt).toBeNull()
    expect(await countOf(env, 'policy')).toBe(1)

    await advance(OPTIONS.replayDelayMs)

    expect(env.handleIncoming).toHaveBeenCalledTimes(2)
    expect(env.messages.rows.get('a')?.policyHandledAt).not.toBeNull()
    expect(names(env)).toEqual(['message:a', 'chat_suppressed:'])
  })

  it('counts a policy that never answers as a failure', async () => {
    const env = environment()
    env.handleIncoming.mockReturnValueOnce(new Promise(() => undefined))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(OPTIONS.policyTimeoutMs)

    expect(await countOf(env, 'policy')).toBe(1)
    expect(names(env)).toEqual(['message:a'])
  })

  it('shows the policy the messages a crash left unseen when the session is ready again', async () => {
    const first = environment()
    first.handleIncoming.mockRejectedValue(new Error('down'))
    const crashed = open(first)
    first.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)
    await crashed.close()

    const second = environment(first)
    second.handleIncoming.mockResolvedValue(true)
    open(second)
    second.client.emit({ event: 'ready', data: {} })
    await advance(0)

    expect(second.handleIncoming).toHaveBeenCalledWith(CHAT, 'stop')
    expect(second.messages.rows.get('a')?.policyHandledAt).not.toBeNull()
    expect(names(second)).toContain('chat_suppressed:')
  })

  it('does nothing while no policy is provided, and leaves the message pending', async () => {
    const env = environment()
    const sequencer = new EventSequencer({
      nextSeq: sessionId => env.nextSeq(sessionId),
      publish: envelope => env.published.push(envelope)
    })
    const pipeline = new SessionEventPipeline(OPTIONS, {
      client: env.client,
      messages: env.messages,
      sequencer,
      claim: key => env.claim(key),
      unclaim: key => env.unclaim(key),
      noteIncoming: at => env.noteIncoming(at),
      parked: env.parked,
      metrics: env.metrics.metrics
    })
    pipeline.start()
    pipelines.push(pipeline)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)

    expect(names(env)).toEqual(['message:a'])
    expect(env.messages.rows.get('a')?.policyHandledAt).toBeNull()
  })

  it('keeps a short text for the policy while bodies are not stored, and drops it once seen', async () => {
    const env = environment()
    env.handleIncoming.mockRejectedValueOnce(new Error('down'))
    open(env, { storeBodies: false })

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(env.messages.rows.get('a')?.body).toBeNull()
    expect(env.messages.rows.get('a')?.policyText).toBe('stop')

    await advance(OPTIONS.replayDelayMs)

    expect(env.handleIncoming).toHaveBeenLastCalledWith(CHAT, 'stop')
    expect(env.messages.rows.get('a')?.policyText).toBeNull()
  })

  it('keeps no text for the policy when it is long or when bodies are stored', async () => {
    const env = environment()
    open(env, { storeBodies: false })

    env.client.emit(message(incoming('long', 1, { body: 'x'.repeat(129) })))
    await advance(0)
    expect(env.messages.rows.get('long')?.policyText).toBeNull()

    const stored = environment()
    open(stored)
    stored.client.emit(message(incoming('b', 1, { body: 'stop' })))
    await advance(0)
    expect(stored.messages.rows.get('b')?.policyText).toBeNull()
  })

  it('retries a chat_suppressed that could not be published', async () => {
    const env = environment()
    env.handleIncoming.mockResolvedValue(true)
    env.nextSeq.mockRejectedValueOnce(new Error('redis down'))
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)
    expect(names(env)).toEqual(['message:a'])

    await advance(OPTIONS.replayDelayMs)

    expect(names(env)).toEqual(['message:a', 'chat_suppressed:'])
  })

  it('does not show the policy a message it has already seen again', async () => {
    const env = environment()
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    env.client.emit(created(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(env.handleIncoming).toHaveBeenCalledTimes(1)
  })

  it('leaves the messages pending, without waiting, while the policy is known to be down', async () => {
    const env = environment()
    env.handleIncoming.mockRejectedValueOnce(new Error('down'))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    env.client.emit(message(incoming('b', 1)))
    await advance(0)

    expect(env.handleIncoming).toHaveBeenCalledTimes(1)
    expect(names(env)).toEqual(['message:a', 'message:b'])

    await advance(OPTIONS.replayDelayMs)

    expect(env.handleIncoming).toHaveBeenCalledTimes(3)
    expect(env.messages.rows.get('b')?.policyHandledAt).not.toBeNull()
  })

  it('stops the pass and backs off when a message cannot be marked as handled', async () => {
    const env = environment()
    jest.spyOn(env.messages, 'markPolicyHandled').mockRejectedValue(new Error('db down'))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)
    await advance(OPTIONS.replayDelayMs)
    await advance(OPTIONS.replayDelayMs)

    // 5 s then 10 s: the second wait is not over yet
    expect(env.handleIncoming).toHaveBeenCalledTimes(2)
  })

  it('holds a message it cannot store for the policy, before publishing it', async () => {
    const env = environment()
    env.messages.failUpsert = true
    const order: string[] = []
    env.holdIncoming.mockImplementation(() => {
      order.push(`held after ${names(env).length} events`)
      return Promise.resolve(undefined)
    })
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(env.holdIncoming).toHaveBeenCalledWith(CHAT, 'stop')
    expect(order).toEqual(['held after 0 events'])
    expect(names(env)).toEqual(['message:a'])
  })

  // A process that dies in the insert, or before it, must not take the opt-out with it
  it('holds a message before it asks the table for it', async () => {
    const env = environment()
    let fail!: (error: Error) => void
    const insert = jest.spyOn(env.messages, 'upsert').mockImplementation(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = reject
        })
    )
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(insert).toHaveBeenCalledTimes(1)
    expect(env.holdIncoming).toHaveBeenCalledWith(CHAT, 'stop')
    fail(new Error('db down'))
  })

  it('holds a message that waits behind one the table is slow to take', async () => {
    const env = environment()
    let fail!: (error: Error) => void
    jest.spyOn(env.messages, 'upsert').mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = reject
        })
    )
    open(env)

    env.client.emit(message(incoming('a', 1)))
    env.client.emit(message(incoming('b', 1, { body: 'stop' })))
    await advance(0)

    expect(env.holdIncoming).toHaveBeenCalledWith(CHAT, 'stop')
    fail(new Error('db down'))
  })

  it('releases what it held once the message is stored, before the policy sees it', async () => {
    const env = environment()
    const order: string[] = []
    env.holdIncoming.mockResolvedValue(() => {
      order.push(`released with ${env.messages.rows.size} rows`)
      return Promise.resolve()
    })
    env.handleIncoming.mockImplementation(() => {
      order.push('handled')
      return Promise.resolve(false)
    })
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(order).toEqual(['released with 1 rows', 'handled'])
  })

  it('keeps what it held for a message it cannot store', async () => {
    const env = environment()
    env.messages.failUpsert = true
    const release = jest.fn((_stored: boolean) => Promise.resolve())
    env.holdIncoming.mockResolvedValue(release)
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(release.mock.calls).toEqual([[false]])
  })

  it('releases what it held for a repeat it drops', async () => {
    const env = environment()
    const release = jest.fn((_stored: boolean) => Promise.resolve())
    open(env)
    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)
    env.holdIncoming.mockResolvedValue(release)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(release.mock.calls).toEqual([[true]])
  })

  // The claim of a process that died before its hold landed: the repeat is the only trace left
  it('keeps what it held for a live repeat the table does not have', async () => {
    const env = environment()
    env.seen.add(`dedupe:${SESSION}:message:a`)
    const release = jest.fn((_stored: boolean) => Promise.resolve())
    env.holdIncoming.mockResolvedValue(release)
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(release.mock.calls).toEqual([[false]])
    expect(names(env)).toEqual([])
    await advance(OPTIONS.replayDelayMs)
    expect(env.settleHeld).toHaveBeenCalledTimes(1)
  })

  it('keeps what it held for a repeat when the table cannot be asked', async () => {
    const env = environment()
    env.seen.add(`dedupe:${SESSION}:message:a`)
    jest.spyOn(env.messages, 'findById').mockRejectedValue(new Error('db down'))
    const release = jest.fn((_stored: boolean) => Promise.resolve())
    env.holdIncoming.mockResolvedValue(release)
    open(env)

    env.client.emit(message(incoming('a', 1, { body: 'stop' })))
    await advance(0)

    expect(release.mock.calls).toEqual([[false]])
  })

  it('goes on when the release fails, and counts it', async () => {
    const env = environment()
    env.holdIncoming.mockResolvedValue(() => Promise.reject(new Error('redis down')))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)

    expect(env.handleIncoming).toHaveBeenCalledTimes(1)
    expect(await countOf(env, 'policy')).toBe(1)
  })

  // The claim of a process that died between taking it and storing the message
  it('takes a reconciled message whose claim is taken but which the table does not have', async () => {
    const env = environment()
    env.seen.add(`dedupe:${SESSION}:message:a`)
    const pipeline = open(env)

    expect(await pipeline.reconcile([incoming('a', 1)])).toBe(1)
    expect(env.messages.rows.has('a')).toBe(true)
  })

  it('drops a reconciled message the table has when its claim is taken', async () => {
    const env = environment()
    const pipeline = open(env)
    env.client.emit(message(incoming('a', 1)))
    await advance(0)
    const upsert = jest.spyOn(env.messages, 'upsert')

    expect(await pipeline.reconcile([incoming('a', 1)])).toBe(0)
    expect(upsert).not.toHaveBeenCalled()
  })

  it('lets the claim stand when the table cannot be asked', async () => {
    const env = environment()
    env.seen.add(`dedupe:${SESSION}:message:a`)
    jest.spyOn(env.messages, 'findById').mockRejectedValue(new Error('db down'))
    const pipeline = open(env)

    expect(await pipeline.reconcile([incoming('a', 1)])).toBe(0)
  })

  it('holds a message the reconciliation found and could not store', async () => {
    const env = environment()
    env.messages.failUpsert = true
    const pipeline = open(env)

    await pipeline.reconcile([incoming('a', 1, { body: 'stop' })])

    expect(env.holdIncoming).toHaveBeenCalledWith(CHAT, 'stop')
  })

  it('holds nothing of our own messages', async () => {
    const env = environment()
    env.messages.failUpsert = true
    open(env)

    env.client.emit(message(incoming('a', 1, { fromMe: true })))
    await advance(0)

    expect(env.holdIncoming).not.toHaveBeenCalled()
  })

  it('shows the policy what it holds until it answers', async () => {
    const env = environment()
    env.messages.failUpsert = true
    env.settleHeld.mockRejectedValueOnce(new Error('db down'))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)
    expect(env.settleHeld).not.toHaveBeenCalled()
    await advance(OPTIONS.replayDelayMs)
    expect(env.settleHeld).toHaveBeenCalledTimes(1)
    await advance(OPTIONS.replayDelayMs * 2)

    expect(env.settleHeld).toHaveBeenCalledTimes(2)
  })

  it('settles what an earlier process held when the session is ready', async () => {
    const env = environment()
    open(env)

    env.client.emit({ event: 'ready', data: {} })
    await advance(0)

    expect(env.settleHeld).toHaveBeenCalledTimes(1)
  })

  it('still publishes a message it can neither store nor hold, and counts both', async () => {
    const env = environment()
    env.messages.failUpsert = true
    env.holdIncoming.mockRejectedValue(new Error('full'))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)

    expect(names(env)).toEqual(['message:a'])
    expect(await countOf(env, 'policy')).toBe(1)
  })

  it('does the rest of the retry while what is held cannot be settled', async () => {
    const env = environment()
    env.handleIncoming.mockRejectedValueOnce(new Error('down'))
    env.settleHeld.mockRejectedValue(new Error('down'))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)
    await advance(OPTIONS.replayDelayMs)

    expect(env.messages.rows.get('a')?.policyHandledAt).not.toBeNull()
  })

  it('backs off while what is held cannot be settled', async () => {
    const env = environment()
    env.messages.failUpsert = true
    env.settleHeld.mockRejectedValue(new Error('down'))
    open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)
    await advance(OPTIONS.replayDelayMs)
    await advance(OPTIONS.replayDelayMs)

    // 5 s then 10 s: the second wait is not over yet
    expect(env.settleHeld).toHaveBeenCalledTimes(1)
  })

  it('announces a chat suppressed elsewhere, and retries until it is published', async () => {
    const env = environment()
    env.nextSeq.mockRejectedValueOnce(new Error('redis down'))
    const pipeline = open(env)

    await pipeline.announceSuppressed(CHAT)
    expect(names(env)).toEqual([])
    await advance(OPTIONS.replayDelayMs)

    expect(names(env)).toEqual(['chat_suppressed:'])
  })

  it('stops retrying when it is closed', async () => {
    const env = environment()
    env.handleIncoming.mockRejectedValue(new Error('down'))
    const pipeline = open(env)

    env.client.emit(message(incoming('a', 1)))
    await advance(0)
    await pipeline.close()
    await advance(OPTIONS.maxReplayDelayMs)

    expect(env.handleIncoming).toHaveBeenCalledTimes(1)
  })
})

function incomingRow(id: string, dto: MessageDto = incoming(id, 10)): Row {
  return {
    id,
    sessionId: SESSION,
    chatId: dto.chatId,
    direction: 'in',
    fromMe: false,
    type: 'chat',
    body: dto.body,
    hasMedia: false,
    ack: 1,
    sentAt: new Date(dto.sentAt),
    receivedAt: new Date(dto.receivedAt),
    emittedAt: null,
    policyHandledAt: null,
    policyText: null,
    seenEvents: [],
    origin: null,
    dto: JSON.parse(JSON.stringify(dto)) as Row['dto'],
    createdAt: new Date()
  }
}

describe('SessionEventPipeline after the shutdown flush', () => {
  const edit = (data: MessageDto): ClientEvent => ({
    event: 'message_edit',
    data: { message: data, newBody: 'edited', prevBody: data.body }
  })

  // The next process: same database and Redis, a new client and pipeline, then `ready`
  const restart = async (env: Env, options: Partial<SessionPipelineOptions> = {}): Promise<Env> => {
    const next = environment(env)
    open(next, options)
    next.client.emit({ event: 'ready', data: {} })
    await advance(10_000)
    // Only what the replay published
    next.published.splice(0, 1)
    return next
  }

  it.each([true, false])(
    'publishes the events about a message it kept back after the message (ordering %s)',
    async orderingEnabled => {
      const env = environment()
      const pipeline = open(env, { orderingEnabled })
      await pipeline.flush()
      pipeline.halt()
      const kept = incoming('kept', 0)

      env.client.emit(message(kept))
      env.client.emit(created(kept))
      env.client.emit(ack(kept, 2))
      env.client.emit(edit(kept))
      await advance(10_000)
      await pipeline.close()

      expect(names(env)).toEqual([])
      const next = await restart(env, { orderingEnabled })
      expect(names(next)).toEqual([
        'message:kept',
        'message_create:kept',
        'message_ack:kept',
        'message_edit:kept'
      ])
      expect(next.parked.lists.size).toBe(0)
    }
  )

  it('keeps the events of a message the flush could not publish in time', async () => {
    const env = environment()
    const pipeline = open(env)
    const held = incoming('held', 30)
    env.client.emit(message(held))
    env.client.emit(ack(held, 2))
    await advance(0)

    pipeline.halt()
    env.client.emit(edit(held))
    await advance(10_000)
    await pipeline.close()

    expect(names(env)).toEqual([])
    const next = await restart(env)
    expect(names(next).slice(0, 3)).toEqual([
      'message:held',
      'message_ack:held',
      'message_edit:held'
    ])
  })

  it('still publishes an event about a message that had gone out', async () => {
    const env = environment()
    const pipeline = open(env)
    const sent = incoming('sent', 0)
    env.client.emit(message(sent))
    await advance(0)
    await pipeline.flush()
    pipeline.halt()

    env.client.emit(ack(sent, 2))
    await advance(0)

    expect(names(env)).toEqual(['message:sent', 'message_ack:sent'])
    expect(env.parked.lists.size).toBe(0)
  })

  it('publishes a message it cannot store: no later run could', async () => {
    const env = environment()
    const pipeline = open(env)
    pipeline.halt()
    env.messages.failUpsert = true

    env.client.emit(message(incoming('unstored', 0)))
    await advance(0)

    expect(names(env)).toEqual(['message:unstored'])
  })

  it('waits to publish a message until its parked events can be read', async () => {
    const env = environment()
    const pipeline = open(env)
    pipeline.halt()
    env.client.emit(message(incoming('kept', 0)))
    await advance(0)
    await pipeline.close()
    jest.spyOn(env.parked, 'list').mockRejectedValueOnce(new Error('redis down'))

    const next = await restart(env)

    expect(names(next)[0]).toBe('message:kept')
  })
})

describe('SessionEventPipeline halted while a release runs', () => {
  it('parks the events of the messages it had not published, in order', async () => {
    const env = environment()
    const pipeline = open(env)
    const first = incoming('first', 30)
    const second = incoming('second', 20)
    let letGo: () => void = () => undefined
    env.nextSeq.mockImplementationOnce(
      () => new Promise<number>(resolve => (letGo = () => resolve(++env.counter.seq)))
    )
    env.client.emit(message(first))
    env.client.emit(message(second))
    env.client.emit(ack(second, 1))
    await advance(OPTIONS.order.windowMs)

    env.client.emit(ack(second, 2))
    await advance(0)
    pipeline.halt()
    letGo()
    await advance(0)
    await pipeline.close()

    expect(names(env)).toEqual(['message:first'])
    const parked = env.parked.lists.get('second') ?? []
    expect(parked.map(event => event.event)).toEqual(['message', 'message_ack', 'message_ack'])
    expect(parked.slice(1).map(event => (event.data as { ack: number }).ack)).toEqual([1, 2])
  })
})

describe('SessionEventPipeline halt, edges', () => {
  const edit = (data: MessageDto): ClientEvent => ({
    event: 'message_edit',
    data: { message: data, newBody: 'edited', prevBody: data.body }
  })
  const parkedNames = (env: Env, id: string): string[] =>
    (env.parked.lists.get(id) ?? []).map(event => event.event)

  const restart = async (env: Env, options: Partial<SessionPipelineOptions> = {}): Promise<Env> => {
    const next = environment(env)
    open(next, options)
    next.client.emit({ event: 'ready', data: {} })
    await advance(10_000)
    next.published.splice(0, 1)
    return next
  }

  // The next stamp of a `seq` waits until the returned function is called
  const holdNextSeq = (env: Env): (() => void) => {
    let letGo: () => void = () => undefined
    env.nextSeq.mockImplementationOnce(
      () => new Promise<number>(resolve => (letGo = () => resolve(++env.counter.seq)))
    )
    return () => letGo()
  }

  // The order whatsapp-web.js emits an incoming message in
  it.each(['held in the buffer', 'after the halt'])(
    'replays both events of a message, message_create first (%s)',
    async when => {
      const env = environment()
      const pipeline = open(env)
      const both = incoming('both', 30)
      if (when === 'after the halt') pipeline.halt()
      env.client.emit(created(both))
      env.client.emit(message(both))
      await advance(0)
      pipeline.halt()
      await pipeline.close()

      const next = await restart(env)

      expect(names(next)).toEqual(['message_create:both', 'message:both'])
    }
  )

  it('keeps an event about a message the running release has not reached', async () => {
    const env = environment()
    const pipeline = open(env)
    const first = incoming('first', 30)
    const second = incoming('second', 20)
    const letGo = holdNextSeq(env)
    env.client.emit(message(first))
    env.client.emit(message(second))
    await advance(OPTIONS.order.windowMs)

    pipeline.halt()
    env.client.emit(ack(second, 2))
    await advance(0)
    letGo()
    await advance(0)
    await pipeline.close()

    expect(names(env)).toEqual(['message:first'])
    expect(parkedNames(env, 'second')).toEqual(['message', 'message_ack'])
  })

  it('publishes the events about the message whose publish the halt found running', async () => {
    const env = environment()
    const pipeline = open(env)
    const first = incoming('first', 30)
    const letGo = holdNextSeq(env)
    env.client.emit(message(first))
    env.client.emit(ack(first, 1))
    await advance(OPTIONS.order.windowMs)
    env.client.emit(edit(first))
    await advance(0)

    pipeline.halt()
    env.client.emit(ack(first, 2))
    await advance(0)
    letGo()
    await advance(0)
    await pipeline.close()

    expect(names(env)).toEqual([
      'message:first',
      'message_ack:first',
      'message_edit:first',
      'message_ack:first'
    ])
    expect(env.parked.lists.size).toBe(0)
  })

  it('does not park a second time what an earlier shutdown parked', async () => {
    const env = environment()
    const pipeline = open(env)
    pipeline.halt()
    const kept = incoming('kept', 30)
    env.client.emit(message(kept))
    env.client.emit(ack(kept, 2))
    await advance(0)
    await pipeline.close()

    const second = environment(env)
    const again = open(second)
    second.client.emit({ event: 'ready', data: {} })
    await advance(0)
    again.halt()
    await again.close()

    expect(parkedNames(env, 'kept')).toEqual(['message', 'message_ack'])
  })

  it('keeps the parked events of a replay that fails, with ordering off', async () => {
    const env = environment()
    const pipeline = open(env, { orderingEnabled: false })
    pipeline.halt()
    const kept = incoming('kept', 0)
    env.client.emit(message(kept))
    env.client.emit(ack(kept, 2))
    await advance(0)
    await pipeline.close()

    const next = environment(env)
    next.nextSeq.mockImplementationOnce(() => Promise.resolve(++next.counter.seq))
    next.nextSeq.mockRejectedValueOnce(new Error('redis down'))
    open(next, { orderingEnabled: false })
    next.client.emit({ event: 'ready', data: {} })
    await advance(OPTIONS.replayDelayMs * 2)

    expect(names(next).slice(1)).toEqual(['message:kept', 'message_ack:kept'])
  })

  it('does not publish again a row published while its parked events were read', async () => {
    const env = environment()
    const pipeline = open(env)
    const held = incoming('held', 30)
    env.client.emit(message(held))
    await advance(0)
    let answer: () => void = () => undefined
    jest
      .spyOn(env.parked, 'list')
      .mockImplementationOnce(
        () => new Promise<ClientEvent[]>(resolve => (answer = () => resolve([])))
      )

    env.client.emit({ event: 'ready', data: {} })
    await advance(OPTIONS.order.windowMs)
    answer()
    await advance(10_000)
    await pipeline.close()

    expect(names(env).filter(name => name === 'message:held')).toHaveLength(1)
  })

  it('publishes the second event of a message that had gone out', async () => {
    const env = environment()
    const pipeline = open(env)
    const both = incoming('both', 0)
    env.client.emit(created(both))
    await advance(0)
    pipeline.halt()

    env.client.emit(message(both))
    env.client.emit(ack(both, 2))
    await advance(0)

    expect(names(env)).toEqual(['message_create:both', 'message:both', 'message_ack:both'])
    expect(env.parked.lists.size).toBe(0)
  })

  it('publishes a held message the database refused: no later run could', async () => {
    const env = environment()
    const pipeline = open(env)
    env.messages.failUpsert = true
    env.client.emit(message(incoming('unstored', 30)))
    await advance(0)

    pipeline.halt()
    await advance(0)

    expect(names(env)).toEqual(['message:unstored'])
    expect(env.parked.lists.size).toBe(0)
  })

  it('publishes one of our own messages the flush could not: no later run would', async () => {
    const env = environment()
    const pipeline = open(env)
    const theirs = incoming('theirs', 30)
    const ours = incoming('ours', 0, { fromMe: true })
    env.client.emit(message(theirs))
    env.client.emit(created(ours))
    env.client.emit(ack(ours, 1))
    await advance(0)

    pipeline.halt()
    env.client.emit(ack(ours, 2))
    await advance(0)
    await pipeline.close()

    expect(names(env)).toEqual(['message_create:ours', 'message_ack:ours', 'message_ack:ours'])
    expect(parkedNames(env, 'ours')).toEqual([])
  })
})

describe('SessionEventPipeline halt after something failed', () => {
  const restart = async (env: Env, options: Partial<SessionPipelineOptions> = {}): Promise<Env> => {
    const next = environment(env)
    open(next, options)
    next.client.emit({ event: 'ready', data: {} })
    await advance(10_000)
    next.published.splice(0, 1)
    return next
  }

  // The next stamp of a `seq` waits until it is let go or refused
  const holdNextSeq = (env: Env): { letGo: () => void; refuse: () => void } => {
    const held = { letGo: (): void => undefined, refuse: (): void => undefined }
    env.nextSeq.mockImplementationOnce(
      () =>
        new Promise<number>((resolve, reject) => {
          held.letGo = () => resolve(++env.counter.seq)
          held.refuse = () => reject(new Error('redis down'))
        })
    )
    return held
  }

  it.each([true, false])(
    'replays both events of a message whose publish had failed (ordering %s)',
    async orderingEnabled => {
      const env = environment()
      const pipeline = open(env, { orderingEnabled })
      const both = incoming('both', 30)
      env.nextSeq.mockRejectedValueOnce(new Error('redis down'))
      env.client.emit(message(both))
      if (orderingEnabled) env.client.emit(created(both))
      await advance(OPTIONS.order.windowMs)
      pipeline.halt()
      if (!orderingEnabled) env.client.emit(created(both))
      await advance(0)
      await pipeline.close()

      const next = await restart(env, { orderingEnabled })

      expect(names(next)).toEqual(['message:both', 'message_create:both'])
    }
  )

  it('keeps an event behind a message whose publish had failed', async () => {
    const env = environment()
    const pipeline = open(env)
    const failed = incoming('failed', 0)
    env.nextSeq.mockRejectedValueOnce(new Error('redis down'))
    env.client.emit(message(failed))
    await advance(0)
    pipeline.halt()
    env.client.emit(ack(failed, 2))
    await advance(0)
    await pipeline.close()

    expect(names(env)).toEqual([])
    expect(names(await restart(env))).toEqual(['message:failed', 'message_ack:failed'])
  })

  it('does not keep back what is about a message the running release already published', async () => {
    const env = environment()
    const pipeline = open(env)
    const first = incoming('first', 30)
    const second = incoming('second', 20)
    env.client.emit(message(first))
    env.client.emit(message(second))
    env.nextSeq.mockImplementationOnce(() => Promise.resolve(++env.counter.seq))
    const held = holdNextSeq(env)
    await advance(OPTIONS.order.windowMs)

    pipeline.halt()
    env.client.emit(created(first))
    env.client.emit(ack(first, 2))
    await advance(0)
    held.letGo()
    await advance(0)

    expect(names(env)).toEqual([
      'message:first',
      'message:second',
      'message_create:first',
      'message_ack:first'
    ])
    expect(env.parked.lists.has('first')).toBe(false)
  })

  it('keeps back the events of a message that failed while the release was being written', async () => {
    const env = environment()
    const pipeline = open(env)
    const first = incoming('first', 30)
    const second = incoming('second', 20)
    let written: () => void = () => undefined
    jest
      .spyOn(env.messages, 'markEmitted')
      .mockImplementationOnce(() => new Promise<number>(resolve => (written = () => resolve(1))))
    env.client.emit(message(first))
    env.client.emit(message(second))
    env.nextSeq.mockImplementationOnce(() => Promise.resolve(++env.counter.seq))
    const held = holdNextSeq(env)
    await advance(OPTIONS.order.windowMs)
    env.client.emit(ack(second, 2))
    await advance(0)
    held.refuse()
    await advance(0)

    pipeline.halt()
    written()
    await advance(0)
    await pipeline.close()

    expect(names(env)).toEqual(['message:first'])
    expect(env.parked.lists.get('second')?.map(event => event.event)).toEqual([
      'message',
      'message_ack'
    ])
  })

  it('does not let a later message of a chat pass one whose parked events cannot be read', async () => {
    const env = environment()
    const pipeline = open(env)
    pipeline.halt()
    env.client.emit(message(incoming('older', 30)))
    env.client.emit(message(incoming('newer', 20)))
    await advance(0)
    await pipeline.close()
    jest.spyOn(env.parked, 'list').mockRejectedValueOnce(new Error('redis down'))

    const next = await restart(env)

    expect(names(next).filter(name => name.startsWith('message:'))).toEqual([
      'message:older',
      'message:newer'
    ])
  })

  it('keeps a message back when only the store of its second event fails', async () => {
    const env = environment()
    const pipeline = open(env)
    pipeline.halt()
    const kept = incoming('kept', 0)
    env.client.emit(message(kept))
    await advance(0)
    env.messages.failUpsert = true
    env.client.emit(created(kept))
    await advance(0)

    expect(names(env)).toEqual([])
    expect(env.parked.lists.get('kept')?.map(event => event.event)).toEqual([
      'message',
      'message_create'
    ])
  })

  it('parks the older events of a message before the newer ones', async () => {
    const env = environment()
    const pipeline = open(env)
    const twice = incoming('twice', 30)
    env.nextSeq.mockRejectedValueOnce(new Error('redis down'))
    env.client.emit(message(twice))
    env.client.emit(ack(twice, 1))
    await advance(OPTIONS.order.windowMs)
    await advance(OPTIONS.replayDelayMs)
    env.client.emit(ack(twice, 2))
    await advance(0)

    pipeline.halt()
    await pipeline.close()

    expect(
      env.parked.lists
        .get('twice')
        ?.slice(1)
        .map(event => (event.data as { ack: number }).ack)
    ).toEqual([1, 2])
  })
})

describe('SessionEventPipeline halt with a backlog being recovered', () => {
  const SMALL: Partial<SessionPipelineOptions> = {
    order: { lateThresholdS: 3, windowMs: 1500, maxHoldMs: 5000, maxMessages: 2 },
    batchEnabled: false
  }
  const ids = ['a', 'b', 'c', 'd', 'e']
  const stored = (id: string): MessageDto => incoming(id, 100 - ids.indexOf(id))

  // Five messages an earlier run stored and never published
  const crashed = async (): Promise<Env> => {
    const env = environment()
    env.nextSeq.mockRejectedValue(new Error('redis down'))
    const pipeline = open(env, SMALL)
    for (const id of ids) env.client.emit(message(stored(id)))
    await advance(0)
    await pipeline.close()
    return environment({ ...env, published: [] })
  }

  it('parks what waited in memory for a message no page had read, and what comes after', async () => {
    const env = await crashed()
    const recovering = open(env, SMALL)
    const letGo: (() => void)[] = []
    env.nextSeq.mockImplementationOnce(
      () => new Promise<number>(resolve => letGo.push(() => resolve(++env.counter.seq)))
    )
    env.client.emit({ event: 'ready', data: {} })
    await advance(0)
    const late = incoming('late', 0)
    env.client.emit(created(late))
    env.client.emit(message(late))
    env.client.emit(ack(stored('e'), 1))
    await advance(0)

    recovering.halt()
    env.client.emit(ack(stored('e'), 2))
    await advance(0)
    letGo.forEach(release => release())
    await advance(0)
    await recovering.close()

    const next = environment({ ...env, published: [] })
    open(next, SMALL)
    next.client.emit({ event: 'ready', data: {} })
    await advance(60_000)

    const all = [...names(env), ...names(next)]
    const at = (name: string): number => all.indexOf(name)
    expect(all.filter(name => name === 'message_ack:e')).toHaveLength(2)
    expect(at('message_ack:e')).toBeGreaterThan(at('message:e'))
    expect(at('message:e')).toBeGreaterThan(-1)
    expect(at('message_create:late')).toBeGreaterThan(-1)
    expect(at('message:late')).toBeGreaterThan(-1)
    for (const id of ids) expect(all.filter(name => name === `message:${id}`)).toHaveLength(1)
  })
})
