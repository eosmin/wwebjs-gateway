import { Logger } from '@nestjs/common'

import { withTimeout } from '../common/lib/timeout.js'
import type { StoredMessage } from '../database/models.js'
import type {
  NewStoredMessage,
  UnemittedQuery
} from '../database/repositories/messages.repository.js'
import type { Metrics } from '../infra/metrics/metrics.service.js'
import type { MessageDto } from '../types/dto.js'
import type { WaEventName } from '../types/events.js'

import { RecoveryBacklog, type BacklogPage } from './event-pipeline.backlog.js'
import { dedupeSuffix, followedMessageId } from './event-pipeline.keys.js'
import type { ParkedFollowers } from './event-pipeline.parked.js'
import type { Emit, EventSequencer } from './event-pipeline.sequencer.js'
import { toMessageDto, toNewStoredMessage } from './event-pipeline.storage.js'
import {
  InboundOrderBuffer,
  buildBatch,
  type BatchReason,
  type MessageBatch,
  type OrderBufferOptions,
  type ReleasedBatch,
  type ReleasedItem
} from './inbound-order-buffer.js'
import type { ClientEvent, WhatsAppClientPort } from './whatsapp-client.port.js'

export type PipelineStage = 'dedupe' | 'store' | 'publish' | 'replay' | 'event' | 'policy'

export interface PipelineMessages {
  // The row as stored: a repeat of a message comes back with the marks it already has
  upsert(
    message: NewStoredMessage
  ): Promise<{ policyHandledAt?: Date | null; emittedAt?: Date | null }>
  findById(sessionId: string, id: string): Promise<StoredMessage | null>
  claimEvent(sessionId: string, id: string, event: MessageEventName): Promise<boolean>
  updateAck(sessionId: string, id: string, ack: number): Promise<boolean>
  markEmitted(sessionId: string, ids: string[], at: Date): Promise<number>
  listUnemitted(query: UnemittedQuery): Promise<StoredMessage[]>
  listUnemittedChats(sessionId: string): Promise<string[]>
  markPolicyHandled(sessionId: string, ids: string[], at: Date): Promise<number>
  listPolicyPending(sessionId: string): Promise<StoredMessage[]>
}

export interface SessionPipelineOptions {
  sessionId: string
  // false when the session or the whole gateway turned ordering off
  orderingEnabled: boolean
  // false when `MESSAGE_BATCH_ENABLED` is off: the messages go out as usual, no `message_batch` follows
  batchEnabled: boolean
  order: OrderBufferOptions
  storeBodies: boolean
  // How long after a failed publish the chat is replayed from the database; every new failure of
  // the chat doubles it, up to the maximum
  replayDelayMs: number
  maxReplayDelayMs: number
  fetchTimeoutMs: number
  // How long the send policy may take to see one incoming message before it counts as failed
  policyTimeoutMs: number
}

// Ends what one hold of the send policy did: whether the table has the message now
export type HeldRelease = (stored: boolean) => Promise<void>

export interface SessionPipelineDeps {
  client: Pick<WhatsAppClientPort, 'onEvent' | 'onSkipped' | 'fetchMessages'>
  messages: PipelineMessages
  sequencer: EventSequencer
  // true the first time a key is seen (Redis SET NX EX)
  claim(key: string): Promise<boolean>
  // Gives a claim back, so a repeat of the event is processed
  unclaim(key: string): Promise<void>
  // A live incoming message was stored (not a recovered one), written by the sender at `sentAt`
  noteIncoming(sentAt: Date): void
  // The send policy's view of an incoming message (clears the unreachable flag, matches the
  // opt-out keywords of the session): true when the chat was just suppressed. Absent while nothing
  // provides it; the messages then stay pending for a later start.
  handleIncoming?(chatId: string, text: string): Promise<boolean>
  // Remembers, without the database, an incoming message that is not stored yet, so the policy
  // allows no send to the chat before it compared it with the opt-out keywords
  holdIncoming?(chatId: string, text: string): Promise<HeldRelease | undefined>
  // Makes the policy see what is held, by this process or an earlier one
  settleHeld?(): Promise<void>
  // The events about a message the shutdown kept back, for the run that publishes the message
  parked: ParkedFollowers
  metrics: Metrics
}

// How many events about messages not published yet are kept in memory
export const MAX_WAITING_EVENTS = 1000

// Ids marked in one statement when the marks that failed are retried
const MARK_CHUNK = 500

// A failing stage logs once per this long; every failure is still counted
const LOG_INTERVAL_MS = 10_000

interface PolicyItem {
  id: string
  chatId: string
  text: string
}

type MessageEventName = 'message' | 'message_create'
type MessageEvent = Extract<ClientEvent, { event: MessageEventName }>

const isMessageEvent = (event: ClientEvent): event is MessageEvent =>
  event.event === 'message' || event.event === 'message_create'

// What the table kept of an event: whether the send policy still has to see it, and whether it is a
// message that has not been published
interface Stored {
  policyPending: boolean
  unpublished: boolean
}

// ClientEvent pairs each name with its data; the generic Emit cannot follow that through the union
const emitClientEvent = (emit: Emit, event: ClientEvent): Promise<void> =>
  (emit as (name: WaEventName, data: unknown) => Promise<void>)(event.event, event.data)

// The path of the events of ONE session: dedupe, store, order, stamp, publish. Events are handled
// one at a time in the order they arrive, so the steps cannot reorder them; the publishing itself
// goes through the sequencer. A new instance is built on every session start, since closing the
// order buffer is permanent.
export class SessionEventPipeline {
  private readonly logger = new Logger(SessionEventPipeline.name)
  private readonly buffer: InboundOrderBuffer<ClientEvent> | undefined
  // The event each message that has not gone out arrived as (held, or its publish failed): it is
  // published under that name, and parked first if the shutdown keeps the message back
  private readonly arrival = new Map<string, MessageEvent>()
  // Stored incoming messages whose publish failed: no event about one may go out before it
  private readonly failed = new Set<string>()
  private readonly replays = new Map<string, NodeJS.Timeout>()
  // Failed replays in a row per chat, for the backoff
  private readonly replayFailures = new Map<string, number>()
  // Direct publishes in flight (publish + mark as emitted), for `close` to wait for
  private readonly publishing = new Set<Promise<void>>()
  // The messages those publishes carry, so a recovery does not publish them a second time
  private readonly inFlight = new Set<string>()
  // The messages of a burst that went out before its publishing failed: the batch of the rest of
  // the burst includes them, so a bot that only reads `message_batch` does not miss them
  private readonly carried = new Map<string, { messages: MessageDto[]; reason: BatchReason }>()
  // The unpublished rows being fed back, a page at a time
  private readonly backlog: RecoveryBacklog
  // Reconciled messages that wait in the table behind the backlog of their chat
  private readonly reconciled = new Set<string>()
  // Published, but the table could not be told; marked again until it takes it
  private readonly unmarked = new Set<string>()
  private markRetry: NodeJS.Timeout | undefined
  private markFailures = 0
  private recoveryRetry: NodeJS.Timeout | undefined
  private recoveryFailures = 0
  // Events about a message that is waiting to be replayed: they go out right behind it
  private readonly orphans = new Map<string, ClientEvent[]>()
  private waitingEvents = 0
  // The second name (`message`, `message_create`) a waiting message is to go out under. Only the
  // name is kept: the message itself comes back from the table
  private readonly owedTwins = new Map<string, MessageEventName>()
  // Ids marked as emitted while a read of the table is running, which that read may still list
  private readonly readers = new Set<Set<string>>()
  private readonly lastLogged = new Map<PipelineStage, number>()
  private policyRetry: NodeJS.Timeout | undefined
  private policyFailures = 0
  // The last pass found the policy unavailable: messages wait for the retry instead of each paying
  // the timeout in front of the stream
  private policyDown = false
  // Something may be held for the policy that it has not compared yet
  private unsettled = false
  // Chats suppressed whose chat_suppressed could not be published yet; retried while the process lives
  private readonly unannounced = new Set<string>()
  private intake: Promise<void> = Promise.resolve()
  private stopListening: (() => void) | undefined
  private stopListeningSkipped: (() => void) | undefined
  private closed = false
  private halted = false
  // Incoming messages kept back since `halt`: an event about one of them must not go out before it
  private readonly keptBack = new Set<string>()
  // The messages a release was given and has not dealt with yet, each with the events that reached it
  // after `halt`: the release publishes them behind it, or keeps them back with it
  private readonly releasing = new Map<string, ClientEvent[]>()
  // Messages the database refused: no later run can publish them
  private readonly unstored = new Set<string>()
  // Parked events read back from Redis: they are in their list already
  private readonly fromRedis = new WeakSet<ClientEvent>()
  // The writes of parked followers, one at a time so they keep their order; `close` waits for them
  private parking: Promise<void> = Promise.resolve()
  // Parked events read with a page of the backlog, until its rows are fed
  private readonly parkedRead = new Map<string, ClientEvent[]>()
  // Messages whose parked followers were read back and are removed once the message is out
  private readonly restored = new Set<string>()

  constructor(
    private readonly options: SessionPipelineOptions,
    private readonly deps: SessionPipelineDeps
  ) {
    this.buffer = options.orderingEnabled
      ? new InboundOrderBuffer<ClientEvent>(options.sessionId, options.order, {
          fetchChatOrder: (chatId, limit) =>
            withTimeout(
              deps.client.fetchMessages(chatId, { limit }),
              options.fetchTimeoutMs,
              'fetchMessages'
            ),
          release: batch => this.track(this.release(batch)),
          releaseFollowers: (_chatId, followers) => this.track(this.releaseFollowers(followers))
        })
      : undefined
    this.backlog = new RecoveryBacklog(options.order.maxMessages, {
      read: (chatId, limit) => this.readPage(chatId, limit),
      feed: rows => this.feed(rows),
      emptied: chatId => {
        // Nothing left to replay: what a failed batch carried belongs to a burst that is over
        this.carried.delete(chatId)
        this.replayFailures.delete(chatId)
      },
      settle: async chatIds => {
        await this.buffer?.drain(chatIds)
        await Promise.allSettled([...this.publishing])
      },
      confirmMarks: () => this.confirmMarks(),
      retryLater: chatId => this.scheduleReplay(chatId),
      failed: error => this.fail('replay', error),
      stopped: () => this.closed || this.halted,
      enqueue: task => this.enqueue(() => task().catch(error => this.fail('replay', error)))
    })
  }

  start(): void {
    if (this.closed) return
    this.stopListening = this.deps.client.onEvent(event => this.accept(event))
    this.stopListeningSkipped = this.deps.client.onSkipped(event => {
      this.deps.metrics.eventsSkipped.inc({ event })
    })
  }

  // Publishes what the order buffer holds, sorted, without waiting for its windows. The graceful
  // shutdown calls it while the stores are still open; `close` then finds nothing held.
  async flush(): Promise<void> {
    if (this.closed) return
    // What the client already handed over is stored and offered to the buffer first
    await this.intake
    await this.buffer?.drain()
    await Promise.allSettled([...this.publishing])
    await this.confirmMarks()
  }

  // The shutdown is about to stop the consumers: from here on an incoming message is stored and not
  // published, so it keeps `emittedAt` null and the next `ready` feeds it back. The events about it
  // are not stored, so they are parked until then. What no later run could publish (our own messages,
  // those the database refused) still goes out.
  halt(): void {
    this.halted = true
    for (const { message, handed, followers } of this.buffer?.close() ?? []) {
      const pending = this.releasing.get(message.id)
      if (pending) {
        pending.push(...followers)
      } else if (handed && !this.failed.has(message.id)) {
        for (const follower of followers) this.publishNow(follower)
      } else if (this.waitsForNextRun(message)) {
        // The events that waited for it are the older ones
        this.keepBack(message.id, [...this.takeWaiting(message), ...followers])
      } else {
        this.publishNow(this.asEvent(message), followers)
      }
    }
    // What waited in memory for a message no page has read
    for (const messageId of new Set([...this.owedTwins.keys(), ...this.orphans.keys()])) {
      if (!this.releasing.has(messageId)) this.keepBack(messageId, this.takeParkable(messageId))
    }
    this.clearRetries()
    for (const timer of this.replays.values()) clearTimeout(timer)
    this.replays.clear()
  }

  // Stops listening and drops what the buffer holds (it stays stored, unpublished, for the next
  // start). Resolves once the work already in flight has finished.
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stopListening?.()
    this.stopListeningSkipped?.()
    this.buffer?.close()
    for (const timer of this.replays.values()) clearTimeout(timer)
    clearTimeout(this.policyRetry)
    this.policyRetry = undefined
    this.unannounced.clear()
    this.replays.clear()
    this.orphans.clear()
    this.owedTwins.clear()
    this.waitingEvents = 0
    this.clearRetries()
    this.backlog.clear()
    this.reconciled.clear()
    this.parkedRead.clear()
    await Promise.allSettled([this.intake, ...this.publishing])
    await this.parking
  }

  private clearRetries(): void {
    clearTimeout(this.markRetry)
    clearTimeout(this.recoveryRetry)
    this.markRetry = undefined
    this.recoveryRetry = undefined
  }

  // Messages the reconciliation found that no event delivered. They take the same path as a live
  // message (dedupe, store, order buffer) behind the events already queued, and leave in a burst of
  // reason `reconcile`. Resolves with how many were new once they are stored; their publishing
  // follows the order buffer. Zero when the pipeline is closed.
  reconcile(messages: MessageDto[]): Promise<number> {
    return new Promise(resolve => {
      this.enqueue(async () => {
        resolve(await this.admit(messages))
      })
    })
  }

  private accept(event: ClientEvent): void {
    if (this.closed) return
    this.deps.metrics.events.inc({ event: event.event })
    // At once, not in its turn: the events ahead of it can be waiting on a slow database, and
    // until the message is stored nothing else remembers that the contact may have asked to stop
    const held =
      isMessageEvent(event) && !event.data.fromMe ? this.holdAhead(event.data) : undefined
    this.enqueue(() => this.process(event, held))
  }

  // Every task catches its own failures, so the chain never breaks
  private enqueue(task: () => Promise<void>): void {
    this.intake = this.intake.then(task)
  }

  private async process(
    event: ClientEvent,
    held: Promise<HeldRelease | undefined> | undefined
  ): Promise<void> {
    try {
      const release = await held
      if (this.closed) return await this.releaseHeld(release, false)
      const key = this.dedupeKey(event)
      if (key !== undefined && !(await this.claim(key))) return await this.dropLive(event, release)
      const stored = await this.store(event)
      // A message that was not stored cannot be replayed: its repeat must not be taken for a duplicate
      if (!stored && key !== undefined) await this.unclaim(key)
      await this.releaseHeld(release, stored !== false)
      if (!stored && isMessageEvent(event) && !event.data.fromMe) this.keepHeld()
      // The key of Redis can be lost (a restart, an eviction): the stored message remembers
      if (stored && isMessageEvent(event) && !(await this.firstDelivery(event))) return
      // Only what is stored moves the baseline: a message that was not cannot be replayed
      if (stored && isMessageEvent(event) && !event.data.fromMe) {
        this.deps.noteIncoming(new Date(event.data.sentAt))
        // Before the message goes out: a contact who asked to stop is suppressed by the time the
        // consumer sees it. Only a message the policy has not seen: a repeat of an old one (the twin
        // event, a re-emit after a reconnect) must not suppress a chat again after an operator lifted it.
        if (stored.policyPending) {
          await this.applyPolicy([
            { id: event.data.id, chatId: event.data.chatId, text: event.data.body }
          ])
        }
      }
      // Not when its other event is waiting already, or failed: that one is stored
      if (!stored && isMessageEvent(event) && !this.arrival.has(event.data.id)) {
        if (!this.keptBack.has(event.data.id)) this.unstored.add(event.data.id)
      }
      const emitted = stored !== false && !stored.unpublished
      const waits = this.halted && this.holdForNextRun(event, emitted)
      if (!waits && !(await this.followBacklog(event))) {
        this.route(event, stored !== false && stored.unpublished)
      }
      if (event.event === 'ready') await this.recover()
    } catch (error) {
      this.fail('event', error)
    }
  }

  private async admit(messages: MessageDto[]): Promise<number> {
    let admitted = 0
    const holds = new Map(
      messages.map(message => [
        message,
        message.fromMe || this.closed ? undefined : this.holdAhead(message)
      ])
    )
    for (const message of messages) {
      if (this.closed) break
      try {
        const event: ClientEvent = { event: 'message', data: message }
        const release = await holds.get(message)
        const key = this.dedupeKey(event)
        if (key !== undefined && !(await this.claim(key))) {
          const row = message.fromMe
            ? 'there'
            : await this.rowOf({ event: 'message', data: message })
          if (row !== 'missing') {
            await this.dropRepeat(release, row)
            continue
          }
        }
        const stored = await this.store(event)
        await this.releaseHeld(release, stored !== false)
        if (!stored) {
          if (key !== undefined) await this.unclaim(key)
          if (!message.fromMe) this.keepHeld()
          continue
        }
        if (!(await this.firstDelivery(event))) continue
        if (!message.fromMe && stored.policyPending) {
          await this.applyPolicy([{ id: message.id, chatId: message.chatId, text: message.body }])
        }
        // Behind the older ones of its chat that are still in the table
        if (this.backlog.has(message.chatId)) this.reconciled.add(message.id)
        else this.hold(message, 'reconcile')
        admitted++
      } catch (error) {
        this.fail('event', error)
      }
    }
    return admitted
  }

  private async holdAhead(message: MessageDto): Promise<HeldRelease | undefined> {
    if (!this.deps.holdIncoming) return undefined
    try {
      return await withTimeout(
        this.deps.holdIncoming(message.chatId, message.body),
        this.options.policyTimeoutMs,
        'send policy hold'
      )
    } catch (error) {
      this.fail('policy', error)
      return undefined
    }
  }

  // An entry that stays is only compared once more
  private async releaseHeld(release: HeldRelease | undefined, stored: boolean): Promise<void> {
    if (!release) return
    try {
      await withTimeout(release(stored), this.options.policyTimeoutMs, 'send policy release')
    } catch (error) {
      this.fail('policy', error)
    }
  }

  // The message could not be stored: the policy has to compare what it holds
  private keepHeld(): void {
    if (!this.deps.holdIncoming) return
    this.unsettled = true
    this.schedulePolicyRetry()
  }

  // Whether the table has the message of a taken claim; `unknown` when it cannot say
  private async rowOf({ data }: MessageEvent): Promise<'there' | 'missing' | 'unknown'> {
    try {
      const row = await this.deps.messages.findById(this.options.sessionId, data.id)
      return row ? 'there' : 'missing'
    } catch (error) {
      this.fail('dedupe', error)
      return 'unknown'
    }
  }

  // A live repeat is dropped on the claim alone; its entry leaves only if the table has the message
  private async dropLive(event: ClientEvent, release: HeldRelease | undefined): Promise<void> {
    if (!release || !isMessageEvent(event)) return
    await this.dropRepeat(release, await this.rowOf(event))
  }

  private async dropRepeat(
    release: HeldRelease | undefined,
    row: 'there' | 'missing' | 'unknown'
  ): Promise<void> {
    await this.releaseHeld(release, row === 'there')
    if (row !== 'there') this.keepHeld()
  }

  private dedupeKey(event: ClientEvent): string | undefined {
    const suffix = dedupeSuffix(event)
    return suffix === undefined
      ? undefined
      : `dedupe:${this.options.sessionId}:${event.event}:${suffix}`
  }

  // Redis down must not stop the stream: without the check a duplicate may get through, and
  // delivery is at-least-once anyway
  private async claim(key: string): Promise<boolean> {
    try {
      return await this.deps.claim(key)
    } catch (error) {
      this.fail('dedupe', error)
      return true
    }
  }

  private async unclaim(key: string): Promise<void> {
    try {
      await this.deps.unclaim(key)
    } catch (error) {
      this.fail('dedupe', error)
    }
  }

  // Whether the stored message has not seen this event yet. The Redis claim is the fast path, but
  // Redis can lose its keys, and a repeat then would be published again; the row is the memory that
  // survives. A database that does not answer lets the event through: at-least-once, as with Redis.
  private async firstDelivery(event: MessageEvent): Promise<boolean> {
    try {
      return await this.deps.messages.claimEvent(this.options.sessionId, event.data.id, event.event)
    } catch (error) {
      this.fail('dedupe', error)
      return true
    }
  }

  // false when the event could not be stored
  private async store(event: ClientEvent): Promise<false | Stored> {
    const { sessionId, storeBodies } = this.options
    try {
      if (isMessageEvent(event)) {
        const row = await this.deps.messages.upsert(
          toNewStoredMessage(
            sessionId,
            event.data,
            storeBodies,
            this.deps.handleIncoming !== undefined
          )
        )
        return { policyPending: !row.policyHandledAt, unpublished: !row.emittedAt }
      } else if (event.event === 'message_ack') {
        await this.deps.messages.updateAck(sessionId, event.data.message.id, event.data.ack)
      }
      return { policyPending: false, unpublished: false }
    } catch (error) {
      this.fail('store', error)
      return false
    }
  }

  // True when the event is about a message of the backlog that no page has read yet: it waits for
  // it, as it would behind a held one
  private async followBacklog(event: ClientEvent): Promise<boolean> {
    const target = followedMessageId(event)
    if (target === undefined || this.backlog.empty || this.isOut(target)) return false
    if (this.buffer?.holdBehind(target, event)) return true
    try {
      const row = await this.deps.messages.findById(this.options.sessionId, target)
      if (row?.direction !== 'in' || row.emittedAt || !this.backlog.has(row.chatId)) return false
    } catch (error) {
      // Without the row it goes out now: early is better than lost
      this.fail('replay', error)
      return false
    }
    // Past the cap it goes out now: early is better than an unbounded wait in memory
    if (this.waitingEvents >= MAX_WAITING_EVENTS) return false
    this.orphan(target, event)
    return true
  }

  // Published, or on its way: no page will read it, so nothing may wait for one
  private isOut(messageId: string): boolean {
    return this.inFlight.has(messageId) || this.unmarked.has(messageId)
  }

  private orphan(messageId: string, event: ClientEvent): void {
    if (this.halted) {
      this.keepBack(messageId, [event])
      return
    }
    if (isMessageEvent(event)) {
      this.owedTwins.set(messageId, event.event)
      return
    }
    this.orphans.set(messageId, [...(this.orphans.get(messageId) ?? []), event])
    this.waitingEvents++
  }

  // What waited for the message, to go out right behind it: its twin first
  private takeWaiting(message: MessageDto): ClientEvent[] {
    const twin = this.owedTwins.get(message.id)
    this.owedTwins.delete(message.id)
    const events = this.orphans.get(message.id) ?? []
    this.orphans.delete(message.id)
    this.waitingEvents -= events.length
    return twin ? [{ event: twin, data: message }, ...events] : events
  }

  // The same without the message at hand, to park them: of a twin only the name is known, and the
  // replay takes the message from its row
  private takeParkable(messageId: string): ClientEvent[] {
    return this.takeWaiting({ id: messageId } as unknown as MessageDto)
  }

  private route(event: ClientEvent, unpublished: boolean): void {
    if (isMessageEvent(event)) {
      const message = event.data
      // A page read it between its two events: it goes out under this name already
      if (this.arrival.get(message.id)?.event === event.event && this.buffer?.holds(message.id))
        return
      // The twin event of a message that is held (message and message_create) waits behind it
      if (this.buffer?.holdBehind(message.id, event)) return
      // Older messages of the chat are still in the table: a page reads this one after them, and
      // publishes it as `message`; its twin waits for that
      if (
        unpublished &&
        !message.fromMe &&
        !this.isOut(message.id) &&
        this.backlog.has(message.chatId)
      ) {
        if (event.event === 'message_create') this.orphan(message.id, event)
        return
      }
      if (this.buffer?.offer(message)) {
        this.arrival.set(message.id, event)
        return
      }
    } else {
      const target = followedMessageId(event)
      if (target !== undefined && this.buffer?.holdBehind(target, event)) return
    }
    this.publishNow(event)
  }

  // Only a stored incoming message is fed back by a later run
  private waitsForNextRun(message: MessageDto): boolean {
    return !message.fromMe && !this.unstored.has(message.id)
  }

  // After `halt`: true when the event is not to be published now, because it is a message that waits
  // for the next run or it is about one that has not gone out
  private holdForNextRun(event: ClientEvent, emitted: boolean): boolean {
    const target = isMessageEvent(event) ? event.data.id : followedMessageId(event)
    if (target === undefined) return false
    const pending = this.releasing.get(target)
    if (pending) {
      pending.push(event)
      return true
    }
    if (isMessageEvent(event)) {
      // The second event of a message that is out, or on its way, follows it
      if (!this.waitsForNextRun(event.data) || emitted || this.isOut(target)) return false
    } else if (!this.keptBack.has(target) && !this.failed.has(target)) {
      return false
    }
    this.keepBack(target, [event])
    return true
  }

  private asEvent(message: MessageDto): ClientEvent {
    return { event: this.arrival.get(message.id)?.event ?? 'message', data: message }
  }

  // The first time a message is kept back, the event it arrived as is parked ahead of the others,
  // unless it was read back from Redis and is in the list already
  private keepBack(messageId: string, followers: ClientEvent[]): void {
    const arrived = this.keptBack.has(messageId) ? undefined : this.arrival.get(messageId)
    const first = arrived && !this.restored.has(messageId) ? [arrived] : []
    this.keptBack.add(messageId)
    for (const follower of [...first, ...followers]) {
      if (this.fromRedis.has(follower)) continue
      this.parking = this.parking.then(async () => {
        try {
          await this.deps.parked.add(this.options.sessionId, messageId, follower)
        } catch (error) {
          this.fail('store', error)
        }
      })
    }
  }

  // A message of a release that `halt` cut, or came before, with its events
  private keepBackReleased({ message, followers }: ReleasedItem<ClientEvent>): void {
    this.keepBack(message.id, [
      ...this.takeWaiting(message),
      ...followers,
      ...(this.releasing.get(message.id) ?? [])
    ])
    this.releasing.delete(message.id)
  }

  // `followers` go out right behind the message, in the same turn of the sequencer
  private publishNow(event: ClientEvent, followers: ClientEvent[] = []): void {
    const messageId = isMessageEvent(event) ? event.data.id : undefined
    if (messageId !== undefined) this.inFlight.add(messageId)
    const flow = this.deps.sequencer
      .run(this.options.sessionId, async emit => {
        if (this.closed) return false
        await emitClientEvent(emit, event)
        if (isMessageEvent(event)) {
          await this.emitFollowers(emit, [...followers, ...this.takeWaiting(event.data)])
        }
        return true
      })
      .then(async published => {
        if (!published || !isMessageEvent(event)) return
        this.arrival.delete(event.data.id)
        if (await this.markEmitted([event.data.id])) {
          this.replayFailures.delete(event.data.chatId)
        }
      })
      .catch((error: unknown) => {
        this.fail('publish', error)
        // Only incoming messages are stored for replay
        if (!isMessageEvent(event) || event.data.fromMe) return
        // Parked events that did not go out are read again by the replay
        if (!this.restored.delete(event.data.id)) this.noteFailed(event)
        this.scheduleReplay(event.data.chatId)
      })
    this.publishing.add(flow)
    void flow.finally(() => {
      this.publishing.delete(flow)
      if (messageId !== undefined) this.inFlight.delete(messageId)
    })
  }

  private noteFailed(event: MessageEvent): void {
    if (this.unstored.has(event.data.id)) return
    this.failed.add(event.data.id)
    if (!this.arrival.has(event.data.id)) this.arrival.set(event.data.id, event)
    // `halt` came while it was failing: nothing else would keep it back
    if (this.halted) this.keepBack(event.data.id, this.takeWaiting(event.data))
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(
      () => undefined,
      () => undefined
    )
    this.publishing.add(settled)
    void settled.then(() => this.publishing.delete(settled))
    return work
  }

  // Publishes one released batch in order. If stamping fails halfway, the messages not yet out stay
  // with `emittedAt` null and the chat is replayed from the database.
  private async release(batch: ReleasedBatch<ClientEvent>): Promise<void> {
    const published: MessageDto[] = []
    let failed = false
    // Before the first await: a `halt` from here on leaves these messages to this release
    for (const { message } of batch.items) this.releasing.set(message.id, [])
    await this.deps.sequencer.run(this.options.sessionId, async emit => {
      try {
        for (const item of batch.items) {
          // A pipeline that closed halfway leaves the rest stored, for the next start
          if (this.closed) return
          if (this.halted && this.waitsForNextRun(item.message)) this.keepBackReleased(item)
          else await this.releaseItem(emit, item, published)
        }
      } catch (error) {
        failed = true
        this.fail('publish', error)
        return
      } finally {
        this.endRelease(batch, published)
      }
      if (!this.options.batchEnabled || this.halted || this.closed) return
      const summary = this.summaryOf(batch)
      if (!summary) return
      try {
        await emit('message_batch', summary)
      } catch (error) {
        // The messages are out; the summary is not worth a replay that would repeat them
        this.fail('publish', error)
      }
    })
    this.keepForReplay(batch, published, failed)
    const marked = await this.markEmitted(published.map(message => message.id))
    for (const message of published) this.inFlight.delete(message.id)
    if (!failed) {
      if (marked) this.replayFailures.delete(batch.chatId)
    } else if (this.hasIncomingLeft(batch, published)) this.scheduleReplay(batch.chatId)
  }

  private async releaseItem(
    emit: Emit,
    { message, followers }: ReleasedItem<ClientEvent>,
    published: MessageDto[]
  ): Promise<void> {
    await emit(this.arrival.get(message.id)?.event ?? 'message', message)
    published.push(message)
    // Out, though not marked yet: what comes about it follows it
    this.inFlight.add(message.id)
    this.countHeld(message)
    await this.emitFollowers(emit, [...this.takeWaiting(message), ...followers])
    // And what reached it after `halt`, while it was going out
    for (;;) {
      const late = this.releasing.get(message.id)?.splice(0) ?? []
      if (late.length === 0) break
      await this.emitFollowers(emit, late)
    }
    this.releasing.delete(message.id)
  }

  // In the turn of the sequencer, so no `halt` falls between the publishing and this
  private endRelease(batch: ReleasedBatch<ClientEvent>, published: MessageDto[]): void {
    const done = new Set(published.map(message => message.id))
    const left = batch.items.filter(item => !done.has(item.message.id))
    for (const item of left) {
      if (!this.waitsForNextRun(item.message)) continue
      this.failed.add(item.message.id)
      if (this.halted && this.releasing.has(item.message.id)) this.keepBackReleased(item)
    }
    if (!this.closed) this.forget(batch, published)
    for (const { message } of batch.items) this.releasing.delete(message.id)
  }

  // Only incoming messages are stored for replay: a batch of our own messages has nothing to replay
  private hasIncomingLeft(batch: ReleasedBatch<ClientEvent>, published: MessageDto[]): boolean {
    const done = new Set(published.map(message => message.id))
    return batch.items.some(({ message }) => !message.fromMe && !done.has(message.id))
  }

  // What was published is done with; what was not keeps its name and its followers for the replay
  private forget(batch: ReleasedBatch<ClientEvent>, published: MessageDto[]): void {
    const done = new Set(published.map(message => message.id))
    for (const { message, followers } of batch.items) {
      if (done.has(message.id)) {
        this.arrival.delete(message.id)
      } else if (!this.halted && followers.length > 0) {
        for (const follower of followers) this.orphan(message.id, follower)
      }
    }
  }

  // The batch the buffer built, or one that adds the messages of the same burst a failure left out
  private summaryOf(batch: ReleasedBatch<ClientEvent>): MessageBatch | undefined {
    const carried = this.carried.get(batch.chatId)
    if (!carried) return batch.batch
    // A message that went out but was not marked comes back in the replay: it counts once
    const seen = new Set<string>()
    const messages = [...carried.messages, ...batch.items.map(item => item.message)].filter(
      message => !seen.has(message.id) && Boolean(seen.add(message.id))
    )
    return buildBatch(batch.chatId, messages, carried.reason)
  }

  private keepForReplay(
    batch: ReleasedBatch<ClientEvent>,
    published: MessageDto[],
    failed: boolean
  ): void {
    // The carried messages only feed the next summary, which is never published with the batch off
    if (!this.options.batchEnabled) return
    const carried = this.carried.get(batch.chatId)
    if (!failed) {
      this.carried.delete(batch.chatId)
    } else if (published.length > 0 || carried) {
      this.carried.set(batch.chatId, {
        messages: [...(carried?.messages ?? []), ...published],
        reason: carried?.reason ?? batch.reason
      })
    }
  }

  private async releaseFollowers(followers: ClientEvent[]): Promise<void> {
    await this.deps.sequencer.run(this.options.sessionId, async emit => {
      if (!this.closed) await this.emitFollowers(emit, followers)
    })
  }

  // Events about a message are not stored: one that fails is dropped, the message is not affected
  private async emitFollowers(emit: Emit, followers: ClientEvent[]): Promise<void> {
    for (const follower of followers) {
      if (this.closed) return
      try {
        await emitClientEvent(emit, follower)
      } catch (error) {
        this.fail('publish', error)
      }
    }
  }

  private countHeld(message: MessageDto): void {
    const { metrics } = this.deps
    if (!message.ordering) return
    metrics.orderingHeld.inc()
    if (message.ordering.reordered) metrics.orderingReordered.inc()
    metrics.orderingHoldSeconds.observe(message.ordering.heldMs / 1000)
  }

  // False when it failed. The ids are kept and marked again before the backlog goes on; a process
  // that dies first publishes those messages again: at-least-once, and the consumers drop duplicates
  // by message id
  private async markEmitted(ids: string[]): Promise<boolean> {
    if (ids.length === 0) return true
    for (const id of ids) {
      this.unstored.delete(id)
      this.failed.delete(id)
    }
    for (const reader of this.readers) for (const id of ids) reader.add(id)
    try {
      await this.deps.messages.markEmitted(this.options.sessionId, ids, new Date())
    } catch (error) {
      for (const id of ids) this.unmarked.add(id)
      this.fail('store', error)
      this.scheduleMarkRetry()
      return false
    }
    for (const id of ids) this.unmarked.delete(id)
    await this.removeParked(ids.filter(id => this.restored.delete(id)))
    return true
  }

  private async removeParked(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    try {
      await this.deps.parked.remove(this.options.sessionId, ids)
    } catch (error) {
      // They expire by themselves, and a published message is never fed again
      this.fail('store', error)
    }
  }

  // The events the shutdown of an earlier run parked behind these messages. A message whose list
  // cannot be read is `unread`: published without it, its events would be lost.
  private async readParked(
    rows: StoredMessage[]
  ): Promise<{ parked: Map<string, ClientEvent[]>; unread: Set<string> }> {
    const parked = new Map<string, ClientEvent[]>()
    const unread = new Set<string>()
    await Promise.all(
      rows.map(async ({ id }) => {
        // Already behind its message in this run
        if (this.restored.has(id)) return
        try {
          const events = await this.deps.parked.list(this.options.sessionId, id)
          if (events.length > 0) parked.set(id, events)
        } catch (error) {
          unread.add(id)
          this.fail('replay', error)
        }
      })
    )
    return { parked, unread }
  }

  // False while the table still refuses. In chunks: an outage can leave many ids
  private async confirmMarks(): Promise<boolean> {
    const ids = [...this.unmarked]
    for (let from = 0; from < ids.length; from += MARK_CHUNK) {
      if (!(await this.markEmitted(ids.slice(from, from + MARK_CHUNK)))) return false
    }
    this.markFailures = 0
    return true
  }

  private scheduleMarkRetry(): void {
    if (this.closed || this.halted || this.markRetry) return
    this.markRetry = setTimeout(() => {
      this.markRetry = undefined
      void this.track(this.confirmMarks())
    }, this.backoffMs(this.markFailures++))
  }

  private backoffMs(failures: number): number {
    return Math.min(this.options.replayDelayMs * 2 ** failures, this.options.maxReplayDelayMs)
  }

  // Feeds the stored, unpublished messages of the session back through the order buffer. It runs on
  // every `ready`: after a crash, a restart, or a reconnect.
  private async recover(): Promise<void> {
    await this.retryPolicy()
    await this.queueBacklog()
  }

  private async queueBacklog(): Promise<void> {
    if (this.closed || this.halted) return
    try {
      const chats = await this.deps.messages.listUnemittedChats(this.options.sessionId)
      this.recoveryFailures = 0
      await this.backlog.add(chats)
    } catch (error) {
      this.fail('replay', error)
      this.scheduleRecovery()
    }
  }

  private scheduleRecovery(): void {
    if (this.closed || this.halted || this.recoveryRetry) return
    this.recoveryRetry = setTimeout(() => {
      this.recoveryRetry = undefined
      this.enqueue(() => this.queueBacklog())
    }, this.backoffMs(this.recoveryFailures++))
  }

  // Shows the send policy each incoming message it has not seen, once, in order. The first failure
  // stops the pass (the policy is down for all of them) and schedules another: a contact who asked
  // to stop must not be left unsuppressed. A message is marked only after the policy answered.
  // While the policy is known to be down only the retry asks it: the messages stay pending.
  private async applyPolicy(items: PolicyItem[], retry = false): Promise<void> {
    if (!this.deps.handleIncoming || (this.policyDown && !retry)) return
    const { policyTimeoutMs } = this.options
    for (const { id, chatId, text } of items) {
      if (this.closed) return
      try {
        const suppressed = await withTimeout(
          this.deps.handleIncoming(chatId, text),
          policyTimeoutMs,
          'send policy'
        )
        if (suppressed) await this.announceSuppressed(chatId)
      } catch (error) {
        this.fail('policy', error)
        this.policyDown = true
        this.schedulePolicyRetry()
        return
      }
      // Not marked: the database is failing too, so the pass stops and the retry shows it again
      if (!(await this.markPolicyHandled(id))) return
    }
    this.policyDown = false
    this.settleBackoff()
  }

  // The backoff starts over once nothing is failing
  private settleBackoff(): void {
    if (!this.policyDown && !this.unsettled && this.unannounced.size === 0) this.policyFailures = 0
  }

  // The suppression is stored already and rejects every send; the event only tells the consumers.
  // A failed publish is retried with the policy retry while the process lives (not after a crash).
  async announceSuppressed(chatId: string): Promise<void> {
    try {
      await this.deps.sequencer.publish(this.options.sessionId, 'chat_suppressed', {
        chatId,
        reason: 'opt_out'
      })
      this.unannounced.delete(chatId)
    } catch (error) {
      this.fail('publish', error)
      this.unannounced.add(chatId)
      this.schedulePolicyRetry()
    }
  }

  private async markPolicyHandled(id: string): Promise<boolean> {
    try {
      await this.deps.messages.markPolicyHandled(this.options.sessionId, [id], new Date())
      return true
    } catch (error) {
      // Seen but not marked: the retry shows it again, which the policy tolerates
      this.fail('store', error)
      this.schedulePolicyRetry()
      return false
    }
  }

  private schedulePolicyRetry(): void {
    if (this.closed || this.policyRetry) return
    const delayMs = Math.min(
      this.options.replayDelayMs * 2 ** this.policyFailures,
      this.options.maxReplayDelayMs
    )
    this.policyFailures++
    this.policyRetry = setTimeout(() => {
      this.policyRetry = undefined
      this.enqueue(() => this.retryPolicy())
    }, delayMs)
  }

  // Its parts do not depend on each other: one that fails does not keep the others waiting
  private async retryPolicy(): Promise<void> {
    if (this.closed || !this.deps.handleIncoming) return
    try {
      const rows = await this.deps.messages.listPolicyPending(this.options.sessionId)
      await this.applyPolicy(
        rows.map(row => ({
          id: row.id,
          chatId: row.chatId,
          text: row.body ?? row.policyText ?? ''
        })),
        true
      )
    } catch (error) {
      this.fail('policy', error)
      this.schedulePolicyRetry()
    }
    for (const chatId of [...this.unannounced]) await this.announceSuppressed(chatId)
    await this.settleHeld()
  }

  private async settleHeld(): Promise<void> {
    if (this.closed) return
    try {
      if (this.deps.settleHeld) {
        await withTimeout(this.deps.settleHeld(), this.options.policyTimeoutMs, 'send policy')
      }
      this.unsettled = false
      this.settleBackoff()
    } catch (error) {
      this.unsettled = true
      this.fail('policy', error)
      this.schedulePolicyRetry()
    }
  }

  // Without the rows marked as emitted while it was reading: a batch can finish after the database
  // answered and before the rows are fed, and those would be published a second time
  private async readPage(chatId: string, limit: number): Promise<BacklogPage> {
    const emittedMeanwhile = new Set<string>()
    this.readers.add(emittedMeanwhile)
    try {
      // One more than asked: its existence is what tells there is another page
      const rows = await this.deps.messages.listUnemitted({
        sessionId: this.options.sessionId,
        chatId,
        limit: limit + 1
      })
      const page = rows.slice(0, limit)
      const { parked, unread } = await this.readParked(
        page.filter(row => !emittedMeanwhile.has(row.id))
      )
      // A message published without its parked events would lose them: the page is read again
      if (unread.size > 0) throw new Error('parked events could not be read')
      for (const [id, events] of parked) this.parkedRead.set(id, events)
      return {
        rows: page.filter(row => !emittedMeanwhile.has(row.id)),
        more: rows.length > limit
      }
    } finally {
      this.readers.delete(emittedMeanwhile)
    }
  }

  private scheduleReplay(chatId: string): void {
    this.backlog.stall(chatId)
    if (this.closed || this.halted || this.replays.has(chatId)) return
    const failures = this.replayFailures.get(chatId) ?? 0
    this.replayFailures.set(chatId, failures + 1)
    const delayMs = Math.min(
      this.options.replayDelayMs * 2 ** failures,
      this.options.maxReplayDelayMs
    )
    const timer = setTimeout(() => {
      this.replays.delete(chatId)
      this.enqueue(() => this.replayChat(chatId))
    }, delayMs)
    this.replays.set(chatId, timer)
  }

  private async replayChat(chatId: string): Promise<void> {
    if (this.closed) return
    await this.backlog.add([chatId])
  }

  // Rows come oldest first. The buffer sorts a chat on its own flush; without a buffer they go out
  // in this order.
  private feed(rows: StoredMessage[]): void {
    const unreadable: string[] = []
    for (const row of rows) {
      // Already on its way out: publishing it again would repeat it
      if (this.inFlight.has(row.id)) continue
      const message = toMessageDto(row)
      if (!message) {
        this.fail('replay', new Error('stored message does not fit the DTO'))
        unreadable.push(row.id)
        // The message is lost to this version; what happened to it is not
        const waiting = this.orphans.get(row.id) ?? []
        this.orphans.delete(row.id)
        this.owedTwins.delete(row.id)
        this.waitingEvents -= waiting.length
        for (const event of waiting) this.publishNow(event)
        continue
      }
      const parked = this.parkedRead.get(row.id)
      this.parkedRead.delete(row.id)
      this.hold(message, this.reconciled.delete(row.id) ? 'reconcile' : 'burst', parked)
    }
    // It can never be published: leaving it unpublished would list and count it on every replay
    // Tracked: the next page must not be read before they are marked
    if (unreadable.length > 0) void this.track(this.markEmitted(unreadable))
  }

  // Into the order buffer even when the message is not late: it was stored first, so it must be
  // sorted with the others of its chat. Without a buffer it goes out as it comes.
  private hold(message: MessageDto, reason: BatchReason, parked: ClientEvent[] = []): void {
    // After `halt` the row and its parked events stay for the next run
    if (this.halted) {
      this.keepBack(message.id, [])
      return
    }
    for (const event of parked) this.fromRedis.add(event)
    // With both of its events parked, the first one names the row; otherwise it is the `message`
    // that was parked or never came, and a parked `message_create` goes out behind it
    const twins = parked.filter(isMessageEvent)
    const first = twins.some(twin => twin.event === 'message') ? twins[0] : undefined
    const event: MessageEvent = { event: first?.event ?? 'message', data: message }
    const followers = parked
      .filter(follower => follower !== first)
      .map(follower => {
        if (!isMessageEvent(follower)) return follower
        const twin: MessageEvent = { event: follower.event, data: message }
        this.fromRedis.add(twin)
        return twin
      })
    if (!this.buffer) {
      if (parked.length > 0) this.restored.add(message.id)
      this.publishNow(event, followers)
      return
    }
    if (!this.buffer.offer(message, reason, true)) return
    if (parked.length > 0) this.restored.add(message.id)
    if (!this.arrival.has(message.id)) this.arrival.set(message.id, event)
    for (const follower of followers) this.buffer.holdBehind(message.id, follower)
  }

  // Identifiers and the error class only: an error message can echo message content. A stage that
  // keeps failing (Redis down) logs once per interval, so the log does not flood.
  private fail(stage: PipelineStage, error: unknown): void {
    this.deps.metrics.pipelineErrors.inc({ stage })
    const now = Date.now()
    const last = this.lastLogged.get(stage)
    if (last !== undefined && now - last < LOG_INTERVAL_MS) return
    this.lastLogged.set(stage, now)
    const kind = error instanceof Error ? error.name : typeof error
    const fields = refusedFields(error)
    this.logger.error(
      `Event pipeline ${stage} failed (session ${this.options.sessionId}): ${kind}${fields}`
    )
  }
}

// Prisma names the arguments it refused in a validation error, after a dump of the data that
// carries message content. Only the names of the columns we write are logged: the dump can
// contain any text, including something shaped like an argument.
const REFUSED_ARGUMENT = /argument `([\w.]+)`/gi
const COLUMNS: Record<keyof NewStoredMessage, true> = {
  id: true,
  sessionId: true,
  chatId: true,
  direction: true,
  fromMe: true,
  type: true,
  body: true,
  hasMedia: true,
  ack: true,
  sentAt: true,
  receivedAt: true,
  origin: true,
  policyText: true,
  dto: true
}

function refusedFields(error: unknown): string {
  if (!(error instanceof Error) || error.name !== 'PrismaClientValidationError') return ''
  const names = [...error.message.matchAll(REFUSED_ARGUMENT)]
    .map(match => match[1] ?? '')
    .filter((name, index, all) => name in COLUMNS && all.indexOf(name) === index)
  return names.length > 0 ? ` (fields: ${names.join(', ')})` : ''
}
