import { randomUUID } from 'node:crypto'

import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { DelayedError, Queue, Worker, type Job } from 'bullmq'
import type { Redis } from 'ioredis'

import { NotFoundError, ServiceBusyError, WhatsAppError } from '../common/errors.js'
import { abortableSleep } from '../common/lib/abortable-sleep.js'
import { withTimeout } from '../common/lib/timeout.js'
import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'
import { IdempotencyRepository } from '../database/repositories/idempotency.repository.js'
import { SessionsRepository } from '../database/repositories/sessions.repository.js'
import { outsideRequest } from '../infra/logger/outside-request.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import { closeQueue, closeWorker } from '../infra/redis/bullmq-close.js'
import { isRedisOutOfMemory } from '../infra/redis/redis-errors.js'
import { RedisService } from '../infra/redis/redis.service.js'
import { EventPipelineService } from '../whatsapp/event-pipeline.service.js'
import { SessionManager } from '../whatsapp/session-manager.service.js'
import { WatchdogService } from '../whatsapp/watchdog.service.js'

import { SendPolicyService } from './send-policy.service.js'
import {
  failure,
  toErrorBody,
  type NewSendJob,
  type SendJobData,
  type SendJobOutcome,
  type SendJobResult,
  type SendJobStatus,
  outcomeToJson,
  sendTooLate,
  jobDataBytes,
  endedData
} from './send-queue.job.js'
import { SendJobDelayed, SendJobProcessor, SendJobYield } from './send-queue.processor.js'

// Jobs added by older versions carry just this name; the ones of this version carry it with the chat
// (see `jobNameOf`)
const JOB_NAME = 'send'
// A job is named after its chat, and the order check reads the name from the hash of the job
// without loading its data: the messages of a conversation keep their order, the other chats of the
// session do not wait behind a job that is held
const jobNameOf = (chatId: string): string => `${JOB_NAME}:${chatId}`
// BullMQ rejects ':' in a queue name, so the TDD's `send:<sessionId>` is written with a hyphen. A session id
// never holds ':' (it matches ^[-_\w]{1,64}$), so two sessions never share a queue.
export const sendQueueName = (sessionId: string): string => `send-${sessionId}`
const COMPLETED_KEPT_SECONDS = 3600
const FAILED_KEPT_SECONDS = 86_400
const CLOSE_TIMEOUT_MS = 15_000
// The close of the lane of a deleted session: the graceful wait, the forced close and the queue
const LANE_RETIRE_TIMEOUT_MS = 25_000
// A job that makes way for an older one comes back after this long
const STEP_ASIDE_MS = 1000
// Putting a job aside is tried this many times, with a growing pause between the tries
const PUT_ASIDE_ATTEMPTS = 3
const PUT_ASIDE_RETRY_MS = 100
// A job that could not be put aside is left to the stalled check, which queues it again when its lock
// expires. This many times before BullMQ fails it; a job that was being dispatched is safe whatever
// the number, because its mark ends it as UNKNOWN_OUTCOME
const MAX_STALLS = 5
// A job that makes way for one that is held waits for it at most this long before it looks again
const STEP_ASIDE_MAX_MS = 30_000
// BullMQ writes the score of a delayed job as its due time in ms times this, plus a counter
const DELAYED_SCORE_UNIT = 0x1000
// The states of a job that is still owed: it counts against the limits of the queue
const PENDING_STATES = ['waiting', 'delayed', 'active', 'prioritized'] as const
// The ids of the waiting and delayed jobs the order check reads: more than any real backlog
const ORDER_CHECK_IDS = 10_000

type SendQueue = Queue<SendJobData, SendJobResult>

// What the pending jobs of a queue amount to
interface Load {
  jobs: number
  bytes: number
}

const NO_LOAD: Load = { jobs: 0, bytes: 0 }

// Room held by a send that was admitted and whose add has not finished
interface Reservation {
  sessionId: string
  bytes: number
}

interface Refusal {
  message: string
  details: { scope: 'session' | 'global'; measure: 'jobs' | 'bytes'; limit: number }
}

const refusalOf = (
  scope: Refusal['details']['scope'],
  measure: Refusal['details']['measure'],
  limit: number,
  message: string
): Refusal => ({ message, details: { scope, measure, limit } })

// Everything one session has: its queue, the worker that drains it and the state of its breaker
interface Lane {
  readonly sessionId: string
  readonly queue: SendQueue
  readonly worker: Worker<SendJobData, SendJobResult>
  readonly processor: SendJobProcessor
  readonly abort: AbortController
  consecutiveHardFailures: number
  breakerTimer: NodeJS.Timeout | undefined
  // True from the moment the call to WhatsApp starts until the job is accounted for
  dispatching: boolean
  // The files of ended jobs that are being dropped from Redis: the queue closes after them
  readonly discards: Set<Promise<void>>
  // The connections BullMQ duplicated for this worker (its blocking commands)
  readonly connections: Redis[]
}

// A caller that waits for the result of one job
interface Waiter {
  sessionId: string
  // Answers the caller (undefined: the wait ends without a result) and stops its timer
  settle: (outcome?: SendJobOutcome) => void
}

export interface SubmitResult {
  jobId: string
  // Present when the caller waited and the job ended in time
  outcome?: SendJobOutcome
}

// The persistent send queue (TDD §6.8): one BullMQ queue and one worker (concurrency 1) per session.
// A message the API accepted is in Redis (AOF) before the call returns, so a restart loses nothing and
// a message is never sent twice: a job that was being dispatched when the process died ends as
// UNKNOWN_OUTCOME instead of going out again.
// Why the room of a send could not be checked, for the counter: only a deadline of ours means a slow
// Redis
function whyNotChecked(error: unknown): string {
  if (isRedisOutOfMemory(error)) return 'out_of_memory'
  return error instanceof WhatsAppError ? 'redis_slow' : 'other'
}

@Injectable()
export class SendQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SendQueueService.name)
  private readonly lanes = new Map<string, Promise<Lane>>()
  // The discards of the queues of deleted sessions that have not ended yet
  private readonly discarding = new Map<string, Promise<void>>()
  // The same lanes once open, for the synchronous reads
  private readonly settledLanes = new Map<string, Lane>()
  // Callers that wait for the result of a job (sync sends). One instance, so no QueueEvents needed.
  private readonly waiters = new Map<string, Waiter>()
  private readonly queueWatchers = new Set<(queues: Queue[]) => void>()
  private unsubscribeRemoved: (() => void) | undefined
  private lastStamp = 0
  private closing = false
  // One drain for the shutdown and the module hook: a second one would wait for the same jobs again
  private drained: Promise<void> | undefined
  // Sends without a key whose add was not confirmed in time: their caller was told to check before
  // sending again, so the job must never go out if it landed. One instance by design, so memory.
  private readonly abandoned = new Set<string>()
  // The load of each session, as the last reading of Redis saw it; the limits of the whole gateway read
  // it. It is never counted up and down on its own: every reading replaces it, so it cannot drift
  private readonly pending = new Map<string, Load>()
  // Sends admitted by this process whose add has not finished, so a burst cannot all pass a limit at once
  private readonly adding = new Set<Reservation>()
  // The checks that are reading Redis: each is told of every send admitted meanwhile, which its
  // reading may miss although its reservation is gone by the time it decides
  private readonly checks = new Set<Set<Reservation>>()
  // How many adds of each session have landed, so a reading that began before one does not replace it
  private readonly landed = new Map<string, number>()

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(SessionManager) private readonly sessions: SessionManager,
    @Inject(SessionsRepository) private readonly sessionRows: SessionsRepository,
    @Inject(SendPolicyService) private readonly policy: SendPolicyService,
    @Inject(EventPipelineService) private readonly pipeline: EventPipelineService,
    @Inject(MetricsService) private readonly metrics: MetricsService,
    @Inject(WatchdogService) private readonly watchdog: WatchdogService,
    @Inject(IdempotencyRepository) private readonly idempotency: IdempotencyRepository
  ) {}

  // Opens a lane for every session so the jobs left by the last run drain as soon as it is ready
  async onModuleInit(): Promise<void> {
    this.unsubscribeRemoved = this.sessions.onDiscard(id => this.drop(id))
    this.watchdog.addBusyCheck(id => this.isSending(id))
    for (const session of await this.sessionRows.list()) await this.lane(session.id)
  }

  // Runs before the sessions are stopped and before Redis closes
  async onModuleDestroy(): Promise<void> {
    await this.drain()
  }

  // The workers finish or yield their job. The graceful shutdown calls it before Nest destroys the
  // modules, while the webhook and socket consumers still hear the result of a drained send.
  drain(): Promise<void> {
    this.drained ??= this.closeLanes()
    return this.drained
  }

  private async closeLanes(): Promise<void> {
    this.closing = true
    this.unsubscribeRemoved?.()
    const lanes = await Promise.all([...this.lanes.values()].map(lane => lane.catch(() => null)))
    await Promise.all(lanes.flatMap(lane => (lane ? [this.closeLane(lane)] : [])))
    this.lanes.clear()
  }

  // ---- API -------------------------------------------------------------------------------------

  // Queues a send. With `waitMs` it also waits that long for the result, and the caller then owns
  // announcing it; without, or when the wait runs out, the result is published as an event. A `jobId`
  // chosen by the caller makes the add idempotent: BullMQ ignores a second job with the same id.
  // `deadline` is the moment after which the send may no longer be queued nor waited for
  async submit(
    job: NewSendJob,
    options: { waitMs?: number; jobId?: string; deadline?: number } = {}
  ): Promise<SubmitResult> {
    // 404 for a session that does not exist, before any queue is made for it
    this.sessions.status(job.sessionId)
    // Taken before any await, so the order of the stamps is the order in which sends were accepted
    const stamp = this.nextStamp()
    // Nothing is queued while Redis cannot take it: the add would wait in the connection's offline queue
    // and go out after the caller was told it failed, so a retry would send the message twice
    this.assertAvailable()
    const bytes = jobDataBytes({ ...job, enqueuedAt: stamp })
    const { lane, reservation } = await this.admit(job.sessionId, bytes)
    const jobId = options.jobId ?? randomUUID()
    // Asked after everything that can take long (the claim of the key, the lane, the count)
    const left = options.deadline === undefined ? Infinity : options.deadline - Date.now()
    if (left <= 0) {
      this.adding.delete(reservation)
      throw sendTooLate(this.config.SEND_ENQUEUE_TIMEOUT_MS)
    }
    const waiting =
      options.waitMs === undefined
        ? undefined
        : this.waitFor(job.sessionId, jobId, Math.min(options.waitMs, left))
    try {
      await this.add(lane, job, jobId, stamp, options.jobId !== undefined)
      this.count(job.sessionId, bytes)
    } catch (error: unknown) {
      // An add nobody confirmed may have landed: it takes its room until Redis is read again
      if (error instanceof ServiceBusyError && !error.nothingQueued)
        this.count(job.sessionId, bytes)
      // The caller gets the error, not a wait; the timer must not outlive the call
      this.waiters.get(jobId)?.settle()
      throw error
    } finally {
      this.adding.delete(reservation)
    }
    // The job is in Redis already: a gauge that cannot be read must not hold the answer back (a caller
    // that was kept waiting would be told it failed, and a retry would send the message twice)
    void this.refreshDepth(lane)
    const outcome = await waiting
    return outcome === undefined ? { jobId } : { jobId, outcome }
  }

  private retryAfterSeconds(ms: number): number {
    return Math.max(1, Math.ceil(ms / 1000))
  }

  // 503 at once while Redis is not connected: every call that needs the queue would otherwise wait in
  // the offline queue of the connection (it retries for ever), and the caller would hang. Public so
  // the send path can refuse before it does work that needs Redis too (resolving a number, the policy).
  assertAvailable(): void {
    if (this.redis.client.status === 'ready') return
    this.countRefusal('redis_down')
    throw new ServiceBusyError(
      'QUEUE_UNAVAILABLE',
      this.retryAfterSeconds(this.config.SEND_ENQUEUE_TIMEOUT_MS),
      true,
      'The send queue (Redis) is not reachable, so the message was not accepted',
      { queued: false }
    )
  }

  // The same refusal for a read of a job: it says nothing about whether a send was queued, because
  // the job may be in Redis already (a caller that read "not queued" could send it again)
  private assertReadable(): void {
    if (this.redis.client.status !== 'ready') throw this.unreadable()
  }

  private unreadable(): ServiceBusyError {
    return new ServiceBusyError(
      'QUEUE_UNAVAILABLE',
      this.retryAfterSeconds(this.config.SEND_ENQUEUE_TIMEOUT_MS),
      false,
      'The send queue (Redis) is not reachable, so the state of the send cannot be read now. Try again; do not send it again with a new key',
      { queued: 'unknown' }
    )
  }

  // Whether the queue could take one more send, for a caller that has costly work to do before it has
  // one (downloading its media). It reserves nothing: `submit` decides again, with the real size
  async ensureRoom(sessionId: string): Promise<void> {
    this.sessions.status(sessionId)
    this.assertAvailable()
    await this.checkRoom(sessionId, 1, () => undefined)
  }

  // Reserves room for the add (released by `submit` once the add ends) when the send fits
  private async admit(
    sessionId: string,
    bytes: number
  ): Promise<{ lane: Lane; reservation: Reservation }> {
    const reservation = { sessionId, bytes }
    const lane = await this.checkRoom(sessionId, bytes, () => {
      this.adding.add(reservation)
      for (const seen of this.checks) seen.add(reservation)
    })
    return { lane, reservation }
  }

  // Opens the lane, reads its load from Redis and refuses a send of `bytes` that does not fit. `accept`
  // runs in the same turn as the decision, so a burst cannot pass a limit together, and a send that is
  // refused never takes room from another. Nothing was added when this fails, so any failure here is
  // "unavailable, not queued" and the caller may retry
  private async checkRoom(sessionId: string, bytes: number, accept: () => void): Promise<Lane> {
    const seen = new Set(this.adding)
    this.checks.add(seen)
    try {
      const lane = await withTimeout(
        this.lane(sessionId),
        this.config.SEND_ENQUEUE_TIMEOUT_MS,
        'send queue'
      )
      const stored = await this.measure(lane)
      if (this.refusal(sessionId, stored, seen, bytes)?.details.scope === 'global') {
        // The others are as last read: a job of theirs may have left since (expired, removed by hand)
        await this.measureOthers(sessionId)
      }
      const refused = this.refusal(sessionId, stored, seen, bytes)
      if (refused) throw this.full(refused)
      accept()
      return lane
    } catch (error: unknown) {
      if (error instanceof ServiceBusyError || error instanceof NotFoundError) throw error
      throw this.unavailable(true, false, whyNotChecked(error))
    } finally {
      this.checks.delete(seen)
    }
  }

  // The pending jobs of a queue and the bytes of their data, both read from Redis. The size of each is
  // asked for without loading it: the data of one can be a file of tens of MB
  private async measure(lane: Lane): Promise<Load> {
    const before = this.landed.get(lane.sessionId)
    const load = await withTimeout(
      this.readLoad(lane.queue),
      this.config.SEND_ENQUEUE_TIMEOUT_MS,
      'send queue load'
    )
    // A session that is being deleted takes no room any more, and a reading that an add overtook is old
    if (this.lanes.has(lane.sessionId) && this.landed.get(lane.sessionId) === before) {
      this.pending.set(lane.sessionId, load)
    }
    return load
  }

  private async readLoad(queue: SendQueue): Promise<Load> {
    const ids = await queue.getRanges([...PENDING_STATES], 0, -1)
    if (ids.length === 0) return NO_LOAD
    const sizes = this.redis.client.pipeline()
    for (const id of ids) sizes.hstrlen(queue.toKey(id), 'data')
    let bytes = 0
    for (const [error, size] of (await sizes.exec()) ?? []) {
      if (error !== null) throw error
      bytes += Number(size)
    }
    return { jobs: ids.length, bytes }
  }

  private async measureOthers(sessionId: string): Promise<void> {
    const others = [...this.settledLanes.values()].filter(lane => lane.sessionId !== sessionId)
    await Promise.all(others.map(lane => this.measure(lane)))
  }

  // A job that just landed counts at once, until the next reading of Redis
  private count(sessionId: string, bytes: number): void {
    if (!this.lanes.has(sessionId)) return
    const load = this.pending.get(sessionId) ?? NO_LOAD
    this.pending.set(sessionId, { jobs: load.jobs + 1, bytes: load.bytes + bytes })
    this.landed.set(sessionId, (this.landed.get(sessionId) ?? 0) + 1)
  }

  // The first limit a send of `bytes` would break: what its own session has in Redis (`stored`), what
  // the others had when last read, and the sends that were being added during the check (`reserved`)
  private refusal(
    sessionId: string,
    stored: Load,
    reserved: ReadonlySet<Reservation>,
    bytes: number
  ): Refusal | undefined {
    const {
      SEND_QUEUE_MAX_PER_SESSION: perSession,
      SEND_QUEUE_MAX_TOTAL: total,
      SEND_QUEUE_MAX_BYTES_PER_SESSION: sessionBytes,
      SEND_QUEUE_MAX_BYTES_TOTAL: totalBytes
    } = this.config
    const own = { ...stored }
    const all = { jobs: 0, bytes: 0 }
    for (const reservation of reserved) {
      const load = reservation.sessionId === sessionId ? own : all
      load.jobs += 1
      load.bytes += reservation.bytes
    }
    for (const [id, load] of this.pending) {
      if (id === sessionId) continue
      all.jobs += load.jobs
      all.bytes += load.bytes
    }
    all.jobs += own.jobs
    all.bytes += own.bytes
    if (own.jobs >= perSession) {
      return refusalOf(
        'session',
        'jobs',
        perSession,
        `The session already has ${own.jobs} sends waiting (SEND_QUEUE_MAX_PER_SESSION is ${perSession})`
      )
    }
    if (all.jobs >= total) {
      return refusalOf(
        'global',
        'jobs',
        total,
        `The gateway already has ${total} sends waiting (SEND_QUEUE_MAX_TOTAL)`
      )
    }
    if (own.bytes + bytes > sessionBytes) {
      return refusalOf(
        'session',
        'bytes',
        sessionBytes,
        `The sends waiting in the session leave no room for this one (SEND_QUEUE_MAX_BYTES_PER_SESSION is ${sessionBytes})`
      )
    }
    if (all.bytes + bytes > totalBytes) {
      return refusalOf(
        'global',
        'bytes',
        totalBytes,
        `The sends waiting in the gateway leave no room for this one (SEND_QUEUE_MAX_BYTES_TOTAL is ${totalBytes})`
      )
    }
    return undefined
  }

  private countRefusal(reason: string): void {
    this.metrics.metrics.sendRefused.inc({ reason })
  }

  private full({ message, details }: Refusal): ServiceBusyError {
    this.countRefusal(`${details.scope}_${details.measure}`)
    return new ServiceBusyError(
      'SEND_QUEUE_FULL',
      this.retryAfterSeconds(this.config.SEND_MIN_INTERVAL_MS + this.config.SEND_JITTER_MS),
      true,
      message,
      details
    )
  }

  private unavailable(nothingQueued: boolean, keyed: boolean, reason: string): ServiceBusyError {
    this.countRefusal(reason)
    return new ServiceBusyError(
      'QUEUE_UNAVAILABLE',
      this.retryAfterSeconds(this.config.SEND_ENQUEUE_TIMEOUT_MS),
      nothingQueued,
      nothingQueued
        ? 'The send queue (Redis) did not answer in time, so the message was not accepted'
        : keyed
          ? 'The send queue (Redis) did not confirm the message in time: it may still be queued. Repeat the request with the same Idempotency-Key'
          : 'The send queue (Redis) did not confirm the message in time: it may still be queued (the gateway then withdraws it without sending it, unless the send had already started or the gateway restarts). Check the chat before sending it again, and use an Idempotency-Key next time',
      { queued: nothingQueued ? false : 'unknown' }
    )
  }

  // The add is bounded too, but it cannot be cancelled: when it times out the job may still land. A send
  // with an Idempotency-Key keeps it (the retry finds it by the key); one without would be sent twice
  // by the retry, so it is abandoned: removed when the add answers, and never dispatched if a worker
  // takes it before that.
  private async add(
    lane: Lane,
    job: NewSendJob,
    jobId: string,
    stamp: number,
    keyed: boolean
  ): Promise<void> {
    const adding = lane.queue.add(
      jobNameOf(job.chatId),
      { ...job, enqueuedAt: stamp },
      {
        jobId,
        // BullMQ keeps it in the hash of the job, where the order check reads it without loading the data
        timestamp: stamp,
        attempts: 1,
        removeOnComplete: { age: COMPLETED_KEPT_SECONDS },
        removeOnFail: { age: FAILED_KEPT_SECONDS }
      }
    )
    try {
      await withTimeout(adding, this.config.SEND_ENQUEUE_TIMEOUT_MS, 'send queue add')
    } catch (error: unknown) {
      if (isRedisOutOfMemory(error)) throw this.outOfMemory()
      if (!(error instanceof WhatsAppError)) throw error
      if (!keyed) this.abandon(lane, jobId, adding)
      throw this.unavailable(false, keyed, 'unconfirmed')
    }
  }

  // The add was refused as a whole, so nothing was queued and the same request may be repeated
  private outOfMemory(): ServiceBusyError {
    this.countRefusal('out_of_memory')
    return new ServiceBusyError(
      'QUEUE_UNAVAILABLE',
      this.retryAfterSeconds(this.config.SEND_ENQUEUE_TIMEOUT_MS),
      true,
      'The send queue (Redis) has no memory left, so the message was not accepted',
      { queued: false }
    )
  }

  private abandon(lane: Lane, jobId: string, adding: Promise<unknown>): void {
    this.abandoned.add(jobId)
    void adding.then(
      async () => {
        // 0: a worker holds the job, and it asks before it dispatches
        const removed = await lane.queue.remove(jobId).catch(() => 0)
        if (removed === 1) this.abandoned.delete(jobId)
      },
      // The add failed after all: there is no job
      () => this.abandoned.delete(jobId)
    )
  }

  private assertNotAbandoned(jobId: string): void {
    if (!this.abandoned.has(jobId)) return
    throw new ServiceBusyError(
      'QUEUE_UNAVAILABLE',
      this.retryAfterSeconds(this.config.SEND_ENQUEUE_TIMEOUT_MS),
      false,
      'The queue did not confirm this message in time and its caller was told so, so it was withdrawn without being sent'
    )
  }

  async status(sessionId: string, jobId: string): Promise<SendJobStatus> {
    this.sessions.status(sessionId)
    this.assertReadable()
    // A frozen Redis looks ready and answers nothing: the read ends here, not at the HTTP backstop
    try {
      return await withTimeout(
        this.readStatus(sessionId, jobId),
        this.config.SEND_ENQUEUE_TIMEOUT_MS,
        'send job read'
      )
    } catch (error: unknown) {
      if (error instanceof WhatsAppError) throw this.unreadable()
      throw error
    }
  }

  private async readStatus(sessionId: string, jobId: string): Promise<SendJobStatus> {
    const lane = await this.lane(sessionId)
    // The state first: a job read before it completes would come back without its result
    const state = await lane.queue.getJobState(jobId)
    if (state === 'unknown')
      throw new NotFoundError('NOT_FOUND', `Send job ${jobId} does not exist`)
    if (state === 'completed') {
      const outcome = (await lane.queue.getJob(jobId))?.returnvalue?.outcome
      if (!outcome) throw new NotFoundError('NOT_FOUND', `Send job ${jobId} does not exist`)
      return outcome.ok
        ? {
            jobId,
            status: 'sent',
            ...(outcome.message !== undefined && { message: outcome.message })
          }
        : { jobId, status: 'failed', error: outcome.error }
    }
    if (state === 'failed') {
      // The same answer the caller got: a job that failed after the mark may have been sent
      const dispatched = (await lane.queue.getJob(jobId))?.data.dispatchedAt !== undefined
      return {
        jobId,
        status: 'failed',
        error: dispatched
          ? {
              code: 'UNKNOWN_OUTCOME',
              message: 'The gateway failed while the message was being sent'
            }
          : { code: 'INTERNAL', message: 'The gateway failed before the message was sent' }
      }
    }
    return { jobId, status: state === 'active' ? 'active' : 'queued' }
  }

  // The clock in milliseconds, forced to grow by at least 1 per call: two sends accepted in the same
  // millisecond, or after the clock stepped back, still have an order. One instance by design, so one
  // counter is enough.
  private nextStamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1)
    return this.lastStamp
  }

  // For the dashboard: the queues now and again whenever a session gets or loses one
  watchQueues(listener: (queues: Queue[]) => void): () => void {
    this.queueWatchers.add(listener)
    listener(this.queues())
    return () => this.queueWatchers.delete(listener)
  }

  private queues(): Queue[] {
    return [...this.settledLanes.values()].map(lane => lane.queue)
  }

  private notifyQueuesChanged(): void {
    for (const listener of this.queueWatchers) listener(this.queues())
  }

  // True while a call to WhatsApp is in flight for the session: the memory guard never restarts it
  isSending(sessionId: string): boolean {
    return this.settledLanes.get(sessionId)?.dispatching ?? false
  }

  // ---- Lanes -----------------------------------------------------------------------------------

  private lane(sessionId: string): Promise<Lane> {
    if (this.closing) return Promise.reject(new Error('The send queue is shutting down'))
    let lane = this.lanes.get(sessionId)
    if (!lane) {
      // The worker of the lane outlives the send that may be opening it: it is made outside
      lane = outsideRequest(() => this.openLane(sessionId))
      this.lanes.set(sessionId, lane)
      lane.catch(() => this.lanes.delete(sessionId))
    }
    return lane
  }

  private async openLane(sessionId: string): Promise<Lane> {
    const queue: SendQueue = new Queue(sendQueueName(sessionId), { connection: this.redis.client })
    // A breaker that was open when the process stopped is not remembered, so the queue starts running
    await queue.resume()
    const abort = new AbortController()
    const processor = new SendJobProcessor(sessionId, {
      config: this.config,
      requireReady: id => this.sessions.requireReady(id),
      policy: this.policy
    })
    // `lane` is assigned below, before the worker can pick a job: it is created with `autorun: false`
    // eslint-disable-next-line prefer-const -- referenced by the processor callback below
    let lane!: Lane
    const { result: worker, duplicates } = this.redis.collectDuplicates(
      () =>
        new Worker<SendJobData, SendJobResult>(
          sendQueueName(sessionId),
          (job, token) => this.process(lane, job, token),
          {
            connection: this.redis.client,
            concurrency: 1,
            autorun: false,
            maxStalledCount: MAX_STALLS
          }
        )
    )
    worker.on('completed', (job, result) => {
      void this.settle(lane, job, result)
    })
    // Backstop for what escapes `process` (the queue itself failing): the caller still gets an answer
    worker.on('failed', job => {
      if (!job) return
      void this.settle(lane, job, this.unexpected(lane, job, new Error('send job failed')))
    })
    worker.on('error', error => {
      this.logger.error(`[${sessionId}] Send worker error: ${error.message}`)
    })
    lane = {
      sessionId,
      queue,
      worker,
      processor,
      abort,
      consecutiveHardFailures: 0,
      breakerTimer: undefined,
      dispatching: false,
      discards: new Set(),
      connections: duplicates
    }
    this.settledLanes.set(sessionId, lane)
    this.notifyQueuesChanged()
    void this.startWorkerWhenLoaded(lane)
    await this.refreshDepth(lane)
    return lane
  }

  // The worker takes no job until the boot has loaded the sessions: a job picked before that finds its
  // session NOT_FOUND, a final failure for a message that was accepted and is still owed. When the
  // rows cannot be read it tries again, since a lane that never starts would hold its jobs for good.
  private async startWorkerWhenLoaded(lane: Lane): Promise<void> {
    for (;;) {
      if (this.closing || lane.abort.signal.aborted) return
      try {
        await this.sessions.whenLoaded()
      } catch (error: unknown) {
        this.logger.error(
          `[${lane.sessionId}] Send worker waits: the sessions could not be loaded (${toErrorBody(error).code})`
        )
        await abortableSleep(this.config.SEND_NOT_READY_RETRY_MS, lane.abort.signal)
        continue
      }
      if (this.closing || lane.abort.signal.aborted) return
      try {
        await lane.worker.run()
      } catch (error: unknown) {
        this.logger.error(`[${lane.sessionId}] Send worker stopped: ${toErrorBody(error).message}`)
      }
      return
    }
  }

  private async closeLane(lane: Lane): Promise<void> {
    lane.abort.abort()
    if (lane.breakerTimer) clearTimeout(lane.breakerTimer)
    // close() waits for the job in hand; a job stuck in WhatsApp must not hold the shutdown forever
    await closeWorker(lane.worker, this.redis.client, CLOSE_TIMEOUT_MS, 'send worker close')
    // Bounded: a Redis that does not answer must not hold the shutdown
    await withTimeout(
      Promise.all(lane.discards),
      this.config.SEND_ENQUEUE_TIMEOUT_MS,
      'media discard'
    ).catch(() => undefined)
    await closeQueue(lane.queue, this.redis.client, 'send queue close')
    this.settledLanes.delete(lane.sessionId)
    this.notifyQueuesChanged()
  }

  // The session was deleted, or one is about to be created with an id that may have had one: the
  // worker stops, whatever the queue still held is discarded, and then the send policy forgets its
  // budgets and flags (after the lane is closed, so no send can write them again) and the idempotency
  // keys are deleted. A new session with the same id must not inherit any of it.
  private async drop(sessionId: string): Promise<void> {
    try {
      await this.dropLane(sessionId)
    } finally {
      // The state goes even when the queue could not be discarded; the failure still reaches the caller
      try {
        await this.policy.forget(sessionId)
      } finally {
        await this.idempotency.deleteBySession(sessionId)
      }
    }
  }

  private async dropLane(sessionId: string): Promise<void> {
    // Nobody will ever finish these jobs: answer the callers now instead of at their timeout
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.sessionId === sessionId) {
        waiter.settle({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Session ${sessionId} was deleted` }
        })
      }
    }
    const pending = this.lanes.get(sessionId)
    this.lanes.delete(sessionId)
    this.pending.delete(sessionId)
    this.landed.delete(sessionId)
    await this.discard(sessionId, pending)
    this.metrics.metrics.sendQueueDepth.remove({ session: sessionId })
  }

  // Closes the lane and removes every job of the queue of a session that is gone, each step bounded
  // because the caller waits for it. What did not end in time is still on its way (a lane that is
  // still opening, a discard Redis did not answer), and until it has ended no later call reports the
  // id as discarded: a session created again with it would otherwise lose the jobs added after it.
  private async discard(sessionId: string, pending: Promise<Lane> | undefined): Promise<void> {
    const earlier = this.discarding.get(sessionId)
    if (earlier) {
      await withTimeout(
        earlier.catch(() => undefined),
        CLOSE_TIMEOUT_MS,
        'earlier send queue discard'
      )
    }
    const retired = this.retire(pending)
    const discard = retired.then(() => this.obliterate(sessionId))
    this.discarding.set(sessionId, discard)
    const forget = (): void => {
      if (this.discarding.get(sessionId) === discard) this.discarding.delete(sessionId)
    }
    discard.then(forget, forget)
    // A close waits out a stuck job before it forces the worker, so it gets the longer bound
    await withTimeout(retired, LANE_RETIRE_TIMEOUT_MS, 'send lane close')
    await withTimeout(discard, CLOSE_TIMEOUT_MS, 'send queue discard')
  }

  // A lane that never opened has nothing to close, but its queue may hold jobs
  private async retire(pending: Promise<Lane> | undefined): Promise<void> {
    const lane = await pending?.catch(() => undefined)
    if (!lane) return
    await this.closeLane(lane)
    // The session is gone for good: nothing reconnects for it again
    for (const connection of lane.connections) this.redis.release(connection)
  }

  private async obliterate(sessionId: string): Promise<void> {
    const queue = new Queue(sendQueueName(sessionId), { connection: this.redis.client })
    try {
      await queue.obliterate({ force: true })
    } finally {
      await closeQueue(queue, this.redis.client, 'send queue close')
    }
  }

  // ---- Processing ------------------------------------------------------------------------------

  private async process(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>,
    token: string | undefined
  ): Promise<SendJobResult> {
    const startedAt = Date.now()
    const jobId = job.id ?? ''
    let result: SendJobResult
    try {
      this.assertNotAbandoned(jobId)
      const wayMs = await this.waitForOlder(lane, job)
      if (wayMs !== undefined) await this.makeWay(lane, job, token, wayMs)
      result = await lane.processor.run(
        job.data,
        {
          recordBudgetSpent: at => job.updateData({ ...job.data, budgetSpentAt: at }),
          leaveLane: (delayMs, waitedMs) => this.leaveForChat(lane, job, token, delayMs, waitedMs),
          markDispatched: async () => {
            // Set first: from the moment the mark may be in Redis the memory guard must see a send
            lane.dispatching = true
            const unmarked = job.data
            try {
              await job.updateData({ ...job.data, dispatchedAt: Date.now() })
              // Asked last: the add may have been given up while the job waited, or just now
              this.assertNotAbandoned(jobId)
            } catch (error: unknown) {
              // The call to WhatsApp never started, so this is not an unknown outcome
              lane.dispatching = false
              // BullMQ keeps the data it failed to write: a later write must not carry that mark
              if (isRedisOutOfMemory(error)) job.data = unmarked
              throw error
            }
          },
          clearDispatched: async () => {
            lane.dispatching = false
            const rest = { ...job.data }
            delete rest.dispatchedAt
            await job.updateData(rest)
          }
        },
        lane.abort.signal
      )
    } catch (error: unknown) {
      if (error instanceof DelayedError) throw error
      if (error instanceof SendJobYield) {
        await this.stepOut(lane, job, token, this.config.SEND_NOT_READY_RETRY_MS, error.waitedMs)
      }
      // Held by a cold-only rule: out of the lane until it is due, the next job takes the worker. A
      // long wait of one chat leaves through `leaveForChat`
      if (error instanceof SendJobDelayed) {
        await this.stepOut(lane, job, token, error.delayMs, error.waitedMs)
      }
      result =
        error instanceof ServiceBusyError
          ? failure(toErrorBody(error))
          : this.unexpected(lane, job, error)
    } finally {
      lane.dispatching = false
    }
    // The mark stays until the end of the job is recorded (see `settle`): a job whose end is lost
    // runs again, and must still not go out
    const withdrawn =
      this.abandoned.has(jobId) &&
      !result.outcome.ok &&
      result.outcome.error.code === 'QUEUE_UNAVAILABLE'
    await this.finish(lane, job, result, startedAt, withdrawn)
    return result
  }

  // A job that is still waiting for the session when the worker stops, or that has to make way for an
  // older one, goes to the delayed set with the time it already waited. It never falls back to the
  // BullMQ default of failing the job: a message that never started must not be lost.
  private async putAside(
    job: Job<SendJobData, SendJobResult>,
    token: string | undefined,
    delayMs: number,
    waitedMs?: number
  ): Promise<never> {
    // A job that never started is not failed for one failed command: the two writes are repeated, which
    // is safe (the same data, the same delay)
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (waitedMs !== undefined) await job.updateData({ ...job.data, waitedMs })
        await job.moveToDelayed(Date.now() + delayMs, token)
        break
      } catch (error: unknown) {
        if (attempt >= PUT_ASIDE_ATTEMPTS) throw error
        await new Promise(resolve => setTimeout(resolve, PUT_ASIDE_RETRY_MS * attempt))
      }
    }
    throw new DelayedError()
  }

  // For a job that must leave the lane now. When it cannot be put aside it is not failed either (it
  // never started): the worker lets go of it without moving it, its lock expires and the stalled
  // check queues it again.
  private async stepOut(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>,
    token: string | undefined,
    delayMs: number,
    waitedMs: number
  ): Promise<never> {
    try {
      return await this.putAside(job, token, delayMs, waitedMs)
    } catch (error: unknown) {
      if (error instanceof DelayedError) throw error
      this.logger.error(
        `[${lane.sessionId}] Could not put send job ${job.id ?? '?'} aside (${toErrorBody(error).code}); it is queued again when its lock expires`
      )
      // BullMQ leaves a job that ends with this error where it is
      throw new DelayedError()
    }
  }

  // For a job that waits for its own chat: out of the lane if Redis lets it. If not it stays and
  // waits there, which needs no write; leaving it to the stalled check would fail it in the end
  private async leaveForChat(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>,
    token: string | undefined,
    delayMs: number,
    waitedMs: number
  ): Promise<void> {
    const unmoved = job.data
    try {
      await this.putAside(job, token, delayMs, waitedMs)
    } catch (error: unknown) {
      if (error instanceof DelayedError) throw error
      // BullMQ keeps the data it failed to write: the wait about to happen must not count twice
      job.data = unmoved
      this.logger.warn(
        `[${lane.sessionId}] Send job ${job.id ?? '?'} waits for its chat in the lane (${toErrorBody(error).code})`
      )
    }
  }

  // Goes to the delayed set for a moment so the older job runs first. If that cannot be done the job
  // runs now, out of order: a late message is better than one that was never sent.
  private async makeWay(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>,
    token: string | undefined,
    delayMs: number
  ): Promise<void> {
    try {
      await this.putAside(job, token, delayMs)
    } catch (error: unknown) {
      if (error instanceof DelayedError) throw error
      this.logger.warn(
        `[${lane.sessionId}] Could not make way for an older job (${toErrorBody(error).code})`
      )
    }
  }

  // After a restart the job that was put aside is promoted to the END of the waiting list once it is
  // due, behind the ones that never left it. Those take the first turn only to find it and make way,
  // so the chat keeps its order. It reads the ids of the waiting, active and delayed jobs and one field of
  // each (the stamp), never the data: a backlog of media would otherwise be loaded on every turn.
  // Answers how long to make way: a moment when an older job is already waiting its turn, and until the
  // older one is due when it is only held (a cold send can be held for hours, and a turn every second of
  // every later message of the chat would cost the worker and Redis more than the wait is worth; the cap
  // is for a held job that is withdrawn in the meantime). undefined: nothing older is pending.
  // An error here must not fail a send that nothing is wrong with.
  private async waitForOlder(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>
  ): Promise<number | undefined> {
    try {
      const client = this.redis.client
      const [waiting, active, delayed] = await Promise.all([
        client.lrange(lane.queue.toKey('wait'), 0, ORDER_CHECK_IDS - 1),
        // With one worker, any other active job is one that was let go and waits for the stalled check
        client.lrange(lane.queue.toKey('active'), 0, ORDER_CHECK_IDS - 1),
        client.zrange(lane.queue.toKey('delayed'), '0', String(ORDER_CHECK_IDS - 1), 'WITHSCORES')
      ])
      // The score of a delayed job is its due time in ms, times 0x1000 plus a counter
      const others: { id: string; dueAt?: number }[] = [...waiting, ...active]
        .filter(id => id !== job.id)
        .map(id => ({ id }))
      for (let i = 0; i + 1 < delayed.length; i += 2) {
        const id = delayed[i] as string
        if (id !== job.id)
          others.push({ id, dueAt: Math.floor(Number(delayed[i + 1]) / DELAYED_SCORE_UNIT) })
      }
      if (others.length === 0) return undefined
      const reads = client.pipeline()
      for (const { id } of others) reads.hmget(lane.queue.toKey(id), 'timestamp', 'name')
      const answers = (await reads.exec()) ?? []
      const mine = jobNameOf(job.data.chatId)
      let wayMs: number | undefined
      answers.forEach(([error, fields], index) => {
        if (error !== null || !Array.isArray(fields)) return
        const [stamp, name] = fields as [string | null, string | null]
        // A job of another chat does not matter; one of an older version has no chat, so it counts
        const sameChat = name === null || name === JOB_NAME || name === mine
        if (!sameChat || !(Number(stamp) < job.timestamp)) return
        const dueAt = others[index]?.dueAt
        const ms =
          dueAt === undefined
            ? STEP_ASIDE_MS
            : Math.min(Math.max(dueAt - Date.now(), STEP_ASIDE_MS), STEP_ASIDE_MAX_MS)
        wayMs = wayMs === undefined ? ms : Math.min(wayMs, ms)
      })
      return wayMs
    } catch (error: unknown) {
      this.logger.warn(`[${lane.sessionId}] Order check failed (${toErrorBody(error).code})`)
      return undefined
    }
  }

  // The processor threw: the gateway failed, not WhatsApp. If the call may have gone out, say so.
  private unexpected(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>,
    error: unknown
  ): SendJobResult {
    this.logger.error(
      `[${lane.sessionId}] Send job ${job.id ?? '?'} threw ${error instanceof Error ? error.name : typeof error}`
    )
    if (lane.dispatching || job.data.dispatchedAt !== undefined) {
      return failure({
        code: 'UNKNOWN_OUTCOME',
        message:
          'The gateway failed while the message was being sent, so whether it was delivered is unknown. Check the chat before sending it again.'
      })
    }
    return failure({ code: 'INTERNAL', message: 'The gateway failed before the message was sent' })
  }

  // The accounting of a finished job. Nothing here may lose the outcome, which is already in the job.
  private async finish(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>,
    result: SendJobResult,
    startedAt: number,
    withdrawn: boolean
  ): Promise<void> {
    const { outcome } = result
    await this.guarded(lane, 'metrics', () => {
      const { sends, sendDurationSeconds } = this.metrics.metrics
      sends.inc({ result: outcome.ok ? 'sent' : outcome.error.code })
      sendDurationSeconds.observe((Date.now() - startedAt) / 1000)
      return Promise.resolve()
    })

    // A withdrawn job never reached WhatsApp: it says nothing about the health of the session
    if (withdrawn) return
    await this.guarded(lane, 'health', async () => {
      const degraded = await this.policy.recordOutcome(
        lane.sessionId,
        result.hardFailure ? 'hard_failure' : 'ok'
      )
      if (degraded) {
        await this.pipeline.publish(lane.sessionId, 'session_error', {
          code: 'SEND_HEALTH_DEGRADED',
          message: 'Too many sends failed: the send budgets of the session are halved for a while'
        })
      }
    })
    await this.guarded(lane, 'breaker', () => this.trackBreaker(lane, result.hardFailure))
  }

  // After BullMQ has recorded the job as completed, so a caller that was just answered finds the
  // result when it asks for the job. A crash between the two loses the announcement, not the result.
  private async settle(
    lane: Lane,
    job: Job<SendJobData, SendJobResult>,
    result: SendJobResult
  ): Promise<void> {
    const jobId = job.id ?? ''
    this.abandoned.delete(jobId)
    // At once and beside the rest: a slow database or bus must not keep the file in Redis
    const dropped = this.guarded(lane, 'job trim', () => this.trimEndedJob(job))
    lane.discards.add(dropped)
    await this.guarded(lane, 'idempotency', () => this.recordIdempotency(job.data, result.outcome))
    const waiter = this.waiters.get(jobId)
    if (waiter) {
      waiter.settle(result.outcome)
    } else {
      await this.guarded(lane, 'event', () => this.announce(lane, jobId, job.data, result.outcome))
    }
    await dropped
    lane.discards.delete(dropped)
    await this.refreshDepth(lane)
  }

  // BullMQ keeps a job that ended for hours: what only a running job needs goes at once, its file
  // above all. Asked from Redis first, because a job that was not recorded as ended runs again
  private async trimEndedJob(job: Job<SendJobData, SendJobResult>): Promise<void> {
    const rest = endedData(job.data)
    if (!rest) return
    const state = await job.getState()
    if (state === 'completed' || state === 'failed') await job.updateData(rest)
  }

  // The key ends with the job, so a replay after BullMQ has dropped the job still gets the answer
  private async recordIdempotency(data: SendJobData, outcome: SendJobOutcome): Promise<void> {
    if (data.idempotencyKey === undefined) return
    if (outcome.ok) {
      await this.idempotency.complete(data.sessionId, data.idempotencyKey, {
        messageId: outcome.message?.id ?? null,
        response: outcomeToJson(outcome)
      })
    } else {
      await this.idempotency.fail(data.sessionId, data.idempotencyKey, {
        response: outcomeToJson(outcome)
      })
    }
  }

  private async announce(
    lane: Lane,
    jobId: string,
    data: SendJobData,
    outcome: SendJobOutcome
  ): Promise<void> {
    const key = data.idempotencyKey === undefined ? {} : { idempotencyKey: data.idempotencyKey }
    if (outcome.ok) {
      await this.pipeline.publish(lane.sessionId, 'message_sent', {
        jobId,
        ...key,
        ...(outcome.message !== undefined && { message: outcome.message })
      })
    } else {
      await this.pipeline.publish(lane.sessionId, 'message_failed', {
        jobId,
        ...key,
        error: outcome.error
      })
    }
  }

  // SEND_BREAKER_THRESHOLD hard failures in a row pause the queue of the session for the cooldown
  private async trackBreaker(lane: Lane, hardFailure: boolean): Promise<void> {
    if (!hardFailure) {
      lane.consecutiveHardFailures = 0
      return
    }
    lane.consecutiveHardFailures += 1
    if (lane.consecutiveHardFailures < this.config.SEND_BREAKER_THRESHOLD) return
    lane.consecutiveHardFailures = 0
    await lane.queue.pause()
    // The lane was closed while the queue was being paused: it must not leave a timer behind
    if (lane.abort.signal.aborted) return
    lane.breakerTimer = setTimeout(() => {
      lane.breakerTimer = undefined
      lane.queue.resume().catch((error: unknown) => {
        this.logger.error(
          `[${lane.sessionId}] Could not resume the queue: ${toErrorBody(error).message}`
        )
      })
    }, this.config.SEND_BREAKER_COOLDOWN_MS)
    lane.breakerTimer.unref()
    await this.pipeline.publish(lane.sessionId, 'session_error', {
      code: 'SEND_BREAKER_OPEN',
      message: `Sending is paused for ${this.config.SEND_BREAKER_COOLDOWN_MS} ms after repeated failures`
    })
  }

  private async guarded(lane: Lane, step: string, work: () => Promise<void>): Promise<void> {
    try {
      await work()
    } catch (error: unknown) {
      this.logger.error(
        `[${lane.sessionId}] Send bookkeeping failed at ${step}: ${toErrorBody(error).message}`
      )
    }
  }

  private async refreshDepth(lane: Lane): Promise<void> {
    try {
      const counts = await withTimeout(
        lane.queue.getJobCounts('waiting', 'delayed'),
        this.config.SEND_ENQUEUE_TIMEOUT_MS,
        'send queue depth'
      )
      const depth = (counts.waiting ?? 0) + (counts.delayed ?? 0)
      this.metrics.metrics.sendQueueDepth.set({ session: lane.sessionId }, depth)
      await this.measure(lane)
    } catch {
      // A gauge is not worth failing a send for
    }
  }

  private waitFor(
    sessionId: string,
    jobId: string,
    waitMs: number
  ): Promise<SendJobOutcome | undefined> {
    return new Promise(resolve => {
      const timer = setTimeout(() => this.waiters.get(jobId)?.settle(), waitMs)
      this.waiters.set(jobId, {
        sessionId,
        settle: outcome => {
          clearTimeout(timer)
          this.waiters.delete(jobId)
          resolve(outcome)
        }
      })
    })
  }
}
