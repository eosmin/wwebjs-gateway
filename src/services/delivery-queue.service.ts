import { randomUUID } from 'node:crypto'

import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common'
import { type Job, type JobType, Queue } from 'bullmq'
import { z } from 'zod'

import { WhatsAppError } from '../common/errors.js'
import { withTimeout } from '../common/lib/timeout.js'
import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'
import { closeQueue } from '../infra/redis/bullmq-close.js'
import { RedisService } from '../infra/redis/redis.service.js'

import { DeliveryLedger, type PendingJob } from './delivery-ledger.js'
import { REDACTED_EVENTS, withoutFiles } from './webhook-payload.js'

// One queue for every webhook: the retries of a delivery are BullMQ attempts of one job, and a
// receiver that is down only slows its own deliveries down, not the sends (those have lanes of their own)
export const DELIVERY_QUEUE_NAME = 'webhook-deliveries'
export const DELIVER_JOB_NAME = 'deliver'

// The add was sent and not confirmed in time: the job may or may not be in the queue
export class QueueUnconfirmedError extends Error {
  constructor(options?: ErrorOptions) {
    super('The delivery queue (Redis) did not confirm the job in time', options)
    this.name = 'QueueUnconfirmedError'
  }
}

// The budget of the queue has no room for the job: nothing was added
export class DeliveryQueueFullError extends Error {
  constructor() {
    super(
      'The delivery queue has no room for this delivery (WEBHOOK_QUEUE_MAX_BYTES_PER_WEBHOOK, WEBHOOK_QUEUE_MAX_BYTES_TOTAL)'
    )
    this.name = 'DeliveryQueueFullError'
  }
}

// How a job went in: whole, or with the file left to its `downloadUrl` to fit the budget
export type EnqueueOutcome = 'queued' | 'queued_without_file'

interface Admitted {
  data: DeliveryJobData
  // False when the room of the job was taken before: the repeat of a held run
  reserved: boolean
}

const PING_EVENT = 'ping'
// A refusal is decided on a read of Redis at most this old
const REREAD_MIN_MS = 1000

const EVENT_NAME = /^[a-z][a-z0-9_]{0,63}$/

// The event as it is POSTed. The job carries all of it (Redis persists it); the copy in the
// database is the redacted one a manual retry starts from.
export const DeliveryEnvelope = z.object({
  id: z.string(),
  // Goes out in the X-Gateway-Event header: a name, never free text
  event: z.string().regex(EVENT_NAME),
  sessionId: z.string(),
  seq: z.number().int(),
  timestamp: z.string(),
  data: z.json()
})
export type DeliveryEnvelope = z.infer<typeof DeliveryEnvelope>

// The job names its webhook itself because the delivery row can be missing (the database was down
// when the dispatcher stored it, TDD §6.9) and the job must still reach the right receiver
export const DeliveryJobData = z.object({
  deliveryId: z.string(),
  webhookId: z.string(),
  envelope: DeliveryEnvelope
})
export type DeliveryJobData = z.infer<typeof DeliveryJobData>

// What a job returns when it finishes: the only record, once the row could not be written, that the
// receiver answered 2xx. Just these literals: never the URL, the secret, the signature or the payload.
export const DELIVERY_OUTCOMES = ['delivered', 'dropped'] as const
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number]

const COMPLETED_KEPT_SECONDS = 3600
const FAILED_KEPT_SECONDS = 86400
// A job of a webhook that takes the media inline carries the file in base64 (up to
// WEBHOOK_INLINE_MEDIA_MAX_BYTES): it is not kept a day. The dead letter in the database is what a
// manual retry sends, and it has no file.
const INLINE_FAILED_KEPT_SECONDS = 3600
// A QR or a pairing code in a finished job is a credential for about a minute: it is not kept for a day
export const CREDENTIAL_KEPT_SECONDS = 300

// What the queue still holds of a delivery: a job that will run (or runs), one that finished
// having sent it (`delivered`), one that finished without sending or without saying (`completed`),
// or one that gave up. A live job outranks the finished ones of the same delivery, because a manual
// retry queues a new job while the failed one it follows is kept; `delivered` outranks `completed`
// because one job that reached the receiver is enough.
export type DeliveryJobState = 'live' | 'delivered' | 'completed' | 'failed'

const LIVE_STATES: JobType[] = ['active', 'waiting', 'delayed', 'prioritized', 'waiting-children']
const STATE_GROUPS: readonly (readonly [JobType[], DeliveryJobState])[] = [
  [LIVE_STATES, 'live'],
  [['completed'], 'completed'],
  [['failed'], 'failed']
]
const PAGE_SIZE = 500
// The id of a job is `<deliveryId>_<random>_<webhookId>`: BullMQ forbids ':' and integers in a
// custom id, and neither a uuid nor '_' is either. The webhook is in it so the bytes of its jobs can
// be told apart without loading them
const JOB_ID_SEPARATOR = '_'
const ONCE_ID = 'held'

// The delivery a job id names; undefined for the id of a job queued before ids carried it
const deliveryIdOf = (jobId: string): string | undefined => {
  const end = jobId.indexOf(JOB_ID_SEPARATOR)
  return end > 0 ? jobId.slice(0, end) : undefined
}

// Undefined for the id of a job queued before ids named the webhook
const webhookIdOf = (jobId: string): string | undefined => jobId.split(JOB_ID_SEPARATOR)[2]

// What a job takes of the budget: the bytes of its data as Redis stores it
const pendingJob = (data: DeliveryJobData): PendingJob => ({
  webhookId: data.webhookId,
  bytes: Buffer.byteLength(JSON.stringify(data))
})

// `returnvalue` is stored as JSON
const readOutcome = (raw: unknown): DeliveryOutcome | undefined => {
  if (typeof raw !== 'string') return undefined
  try {
    const value: unknown = JSON.parse(raw)
    return DELIVERY_OUTCOMES.find(outcome => outcome === value)
  } catch {
    return undefined
  }
}

// Anything but the exact literal (no result, an older job, a value this code does not know) is
// read as a finished job that said nothing (`readOutcome` leaves it undefined)
const finishedState = (
  state: DeliveryJobState,
  outcome: DeliveryOutcome | undefined
): DeliveryJobState => (state === 'completed' && outcome === 'delivered' ? 'delivered' : state)

// Where the deliveries wait for an attempt (TDD §6.9). The routes (test, retry) and the
// dispatcher put jobs in; the processor takes them out.
@Injectable()
export class DeliveryQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(DeliveryQueueService.name)
  // Opened by the first use, so building the module touches no Redis
  private queue: Queue<DeliveryJobData> | undefined
  // Jobs whose add was not confirmed in time and whose delivery was left as a dead letter: they must
  // not send if they landed. One instance by design, so memory.
  private readonly abandoned = new Set<string>()
  // Deliveries being put back in the queue right now, and those that were at any moment since the
  // last read of the queue began (see `requeuedSinceRead`)
  private readonly requeueing = new Set<string>()
  private requeued = new Set<string>()
  // The bytes of the jobs that have not ended, and the jobs whose add has not answered yet
  private readonly ledger = new DeliveryLedger()
  private readonly adding = new Set<string>()
  private reading: Promise<void> | undefined
  // Whether the ledger was read from Redis at all (not until the first delivery), and when a read
  // was last started, whatever came of it
  private loaded = false
  private triedAt = 0

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RedisService) private readonly redis: RedisService
  ) {}

  // Every enqueue is a new job on purpose: a manual retry of a delivery whose last job is still
  // kept (a failed one stays a day) must not be swallowed as a duplicate of it. The id says whose job
  // it is (see `jobStates`) and ends in a part that is new each time. `once` is the exception, for
  // the dispatcher of a held event: it repeats its run, and while the job of the run before is kept
  // the delivery gets no second one.
  // `unlogged` says the delivery has no row: there is no dead letter to retry from, so a job that
  // lands late is the only copy of the event and is sent.
  // The queue is bounded in bytes, per webhook and in all: a job that does not fit goes without its
  // file, and one that still does not is refused (`DeliveryQueueFullError`), except an `unlogged`
  // one. A ping and a credential are small and short-lived, and are never held back.
  async enqueue(
    data: DeliveryJobData,
    options: { inlineMedia?: boolean; once?: boolean; unlogged?: boolean } = {}
  ): Promise<EnqueueOutcome> {
    // `deliveryIdOf` splits the id of the job at the first separator
    if (data.deliveryId === '' || /[_:]/.test(data.deliveryId)) {
      throw new Error('The delivery id cannot be used in the id of a job')
    }
    // The add of a job would wait in the offline queue of the connection and go out when Redis is back,
    // long after the caller was told it failed (the delivery is marked failed and the job runs anyway)
    this.assertConnected()
    const credential = REDACTED_EVENTS.includes(data.envelope.event)
    const failedKept = credential
      ? CREDENTIAL_KEPT_SECONDS
      : options.inlineMedia === true
        ? INLINE_FAILED_KEPT_SECONDS
        : FAILED_KEPT_SECONDS
    const jobId = [
      data.deliveryId,
      options.once === true ? ONCE_ID : randomUUID(),
      data.webhookId
    ].join(JOB_ID_SEPARATOR)
    const admitted = await this.admit(jobId, data, {
      exempt: credential || data.envelope.event === PING_EVENT,
      once: options.once === true,
      unlogged: options.unlogged === true
    })
    // Asked again: the budget may have had to be read, and the connection can drop meanwhile
    if (this.redis.client.status !== 'ready' && admitted.reserved) this.release(jobId)
    this.assertConnected()
    const adding = this.open().add(DELIVER_JOB_NAME, admitted.data, {
      jobId,
      attempts: this.config.WEBHOOK_MAX_ATTEMPTS,
      backoff: { type: 'exponential', delay: this.config.WEBHOOK_BACKOFF_MS },
      removeOnComplete: { age: credential ? CREDENTIAL_KEPT_SECONDS : COMPLETED_KEPT_SECONDS },
      removeOnFail: { age: failedKept }
    })
    if (admitted.reserved) this.follow(jobId, adding)
    try {
      await withTimeout(adding, this.config.SEND_ENQUEUE_TIMEOUT_MS, 'delivery queue add')
    } catch (error: unknown) {
      if (!(error instanceof WhatsAppError)) throw error
      // The add cannot be cancelled and may still land: the caller is told it failed (the delivery is
      // marked failed), so a job that lands late is abandoned and never delivers behind it (not a
      // `once` job: the repeat of the run would find it, and it is the only job of the delivery)
      if (options.once !== true && options.unlogged !== true) this.abandon(jobId, adding)
      throw new QueueUnconfirmedError({ cause: error })
    }
    return admitted.data === data ? 'queued' : 'queued_without_file'
  }

  // A job that will not run again: its room is free and its file leaves Redis, where a finished job
  // is kept for a while. A manual retry starts from the stored copy, which never had the file.
  // Never rejects: a file Redis does not let go of stays until the job is purged.
  async ended(job: Pick<Job, 'id' | 'data' | 'updateData'>): Promise<void> {
    if (job.id !== undefined) this.ledger.remove(job.id)
    const parsed = DeliveryJobData.safeParse(job.data)
    if (!parsed.success) return
    const envelope = withoutFiles(parsed.data.envelope)
    if (envelope === undefined) return
    try {
      await job.updateData({ ...parsed.data, envelope })
    } catch (error: unknown) {
      const kind = error instanceof Error ? error.name : typeof error
      this.logger.warn(
        `The file of the finished job of delivery ${parsed.data.deliveryId} could not be dropped: ${kind}`
      )
    }
  }

  private assertConnected(): void {
    if (this.redis.client.status !== 'ready') {
      throw new Error('The delivery queue (Redis) is not connected')
    }
  }

  // Takes room for a job and says what to queue. The decision and the reservation run in one turn,
  // after the last wait, so a burst cannot pass a limit together
  private async admit(
    jobId: string,
    data: DeliveryJobData,
    { exempt, once, unlogged }: { exempt: boolean; once: boolean; unlogged: boolean }
  ): Promise<Admitted> {
    if (exempt) return this.reserve(jobId, data)
    try {
      // The run before this one queued it (it may have finished since): adding it again does nothing
      if (once) {
        if (this.adding.has(jobId) || (await this.isQueued(jobId))) return { data, reserved: false }
        this.ledger.remove(jobId)
      }
      if (!this.loaded || this.isStaleAndFull(data)) await this.readLedger()
    } catch (error: unknown) {
      // One without a row goes, made small. With nothing known nothing is added (a delivery with a
      // row is a dead letter); a ledger read before is still good to decide on
      if (unlogged) return this.reserve(jobId, this.lighten(data))
      if (!this.loaded) throw error
    }
    if (this.fits(data)) return this.reserve(jobId, data)
    const light = this.lighten(data)
    if (unlogged || (light !== data && this.fits(light))) return this.reserve(jobId, light)
    throw new DeliveryQueueFullError()
  }

  private async isQueued(jobId: string): Promise<boolean> {
    const found = this.redis.client.exists(this.open().toKey(jobId))
    return (await withTimeout(found, this.config.SEND_ENQUEUE_TIMEOUT_MS, 'delivery job read')) > 0
  }

  // `adding` is joined in the same turn: a read that starts before the add must not forget the job
  private reserve(jobId: string, data: DeliveryJobData): Admitted {
    this.adding.add(jobId)
    this.ledger.add(jobId, pendingJob(data))
    return { data, reserved: true }
  }

  // The same object when there is no file to leave out
  private lighten(data: DeliveryJobData): DeliveryJobData {
    const envelope = withoutFiles(data.envelope)
    return envelope === undefined ? data : { ...data, envelope }
  }

  private fits(data: DeliveryJobData): boolean {
    return this.ledger.fits(pendingJob(data), {
      perWebhook: this.config.WEBHOOK_QUEUE_MAX_BYTES_PER_WEBHOOK,
      total: this.config.WEBHOOK_QUEUE_MAX_BYTES_TOTAL
    })
  }

  private isStaleAndFull(data: DeliveryJobData): boolean {
    return Date.now() - this.triedAt >= REREAD_MIN_MS && !this.fits(data)
  }

  // The room of a job is kept while its add may still land
  private follow(jobId: string, adding: Promise<unknown>): void {
    void adding.then(
      () => this.adding.delete(jobId),
      () => this.release(jobId)
    )
  }

  private release(jobId: string): void {
    this.adding.delete(jobId)
    this.ledger.remove(jobId)
  }

  // One read at a time, shared by whoever asks while it runs
  private readLedger(): Promise<void> {
    this.triedAt = Date.now()
    this.reading ??= this.readPending().finally(() => {
      this.reading = undefined
    })
    return withTimeout(this.reading, this.config.SEND_ENQUEUE_TIMEOUT_MS, 'delivery queue load')
  }

  // Makes the ledger say what Redis holds: the jobs it did not know are measured, without loading
  // them, and the ones that left are forgotten. A job added while this runs is not touched
  private async readPending(): Promise<void> {
    const known = this.ledger.ids().filter(id => !this.adding.has(id))
    const queue = this.open()
    const ids = await queue.getRanges(LIVE_STATES, 0, -1)
    const unknown = ids.filter(id => !this.ledger.has(id))
    for (let start = 0; start < unknown.length; start += PAGE_SIZE) {
      const page = unknown.slice(start, start + PAGE_SIZE)
      const pipeline = this.redis.client.pipeline()
      for (const id of page) pipeline.hstrlen(queue.toKey(id), 'data')
      const answers = (await pipeline.exec()) ?? []
      answers.forEach(([error, size], index) => {
        if (error !== null) throw error
        const id = page[index]
        if (id !== undefined && Number(size) > 0) {
          this.ledger.add(id, { webhookId: webhookIdOf(id), bytes: Number(size) })
        }
      })
    }
    const pending = new Set(ids)
    for (const id of known) if (!pending.has(id)) this.ledger.remove(id)
    this.loaded = true
  }

  // Asked by the processor before it sends: a worker can take a late job before its removal does.
  // True once: the processor drops the job it is told about
  takeAbandoned(jobId: string): boolean {
    return this.abandoned.delete(jobId)
  }

  private abandon(jobId: string, adding: Promise<{ remove: () => Promise<void> }>): void {
    this.abandoned.add(jobId)
    void adding.then(
      job =>
        job.remove().then(
          () => {
            this.ledger.remove(jobId)
            this.abandoned.delete(jobId)
          },
          // A worker holds it: the mark stays until the processor drops it
          () => undefined
        ),
      // The add failed after all: there is no job
      () => this.abandoned.delete(jobId)
    )
  }

  // Wraps a manual retry, which makes a row `pending` before its new job is in the queue
  async requeuing<T>(deliveryId: string, work: () => Promise<T>): Promise<T> {
    this.requeueing.add(deliveryId)
    this.requeued.add(deliveryId)
    try {
      return await work()
    } finally {
      this.requeueing.delete(deliveryId)
    }
  }

  // True when the last `jobStates` may not show the job of a retry of this delivery: one was under
  // way when the read began, or started after it. What the read says of that delivery is old.
  requeuedSinceRead(deliveryId: string): boolean {
    return this.requeued.has(deliveryId)
  }

  // The state of the job of every delivery the queue holds, by delivery id. It reads the ids of the
  // jobs (live, an hour of completed, a day of failed), so it is for the sweep of stale rows, not for
  // a request. It never loads a job: the data of one can carry a file of several MB, and a day of
  // them is what this would pull into memory. The id names the delivery, and of a finished job it
  // reads a single field of its hash, the result the processor returned (`delivered` or `dropped`).
  // A finished job is kept an hour, so after that its delivery has no job here; a job queued before
  // its id named the delivery has no name to read and counts as no job.
  async jobStates(): Promise<Map<string, DeliveryJobState>> {
    this.requeued = new Set(this.requeueing)
    const queue = this.open()
    const client = await queue.getBackend().client
    const states = new Map<string, DeliveryJobState>()
    // Each group is read whole, in one call (one script in Redis): read page by page, a job that
    // leaves a group shifts the ones behind it past the next page, and a live job that is missed
    // sends its delivery to the dead letters. The groups run from live to finished, the way a job
    // moves, so one that changes group between two calls is seen in the later one.
    for (const [types, state] of STATE_GROUPS) {
      const ids = await queue.getRanges(types, 0, -1)
      const named = ids.flatMap(jobId => {
        const deliveryId = deliveryIdOf(jobId)
        return deliveryId === undefined ? [] : [{ jobId, deliveryId }]
      })
      const outcomes = state === 'completed' ? await this.outcomes(client, queue, named) : []
      named.forEach(({ deliveryId }, index) => {
        const found = finishedState(state, outcomes[index])
        const seen = states.get(deliveryId)
        // The groups run from the strongest state down, so only a delivery not seen yet is added;
        // among finished jobs one that delivered replaces one that did not
        if (seen === undefined) states.set(deliveryId, found)
        else if (seen === 'completed' && found === 'delivered') states.set(deliveryId, found)
      })
    }
    return states
  }

  // The `returnvalue` field of each job and nothing else; the commands of a page go out together on
  // the one connection. A read that fails is thrown, not read as a result that said nothing: that would send
  // a delivered row to the dead letters. The sweep stops and the next run starts again.
  private async outcomes(
    client: Awaited<ReturnType<Queue['getBackend']>['client']>,
    queue: Queue<DeliveryJobData>,
    jobs: readonly { jobId: string }[]
  ): Promise<(DeliveryOutcome | undefined)[]> {
    const outcomes: (DeliveryOutcome | undefined)[] = []
    for (let start = 0; start < jobs.length; start += PAGE_SIZE) {
      const page = jobs.slice(start, start + PAGE_SIZE)
      outcomes.push(
        ...(await Promise.all(
          page.map(({ jobId }) => client.hget(queue.toKey(jobId), 'returnvalue').then(readOutcome))
        ))
      )
    }
    return outcomes
  }

  // For the queue dashboard (Bull Board): the listener gets the queue once, as the send queue does
  // when its lanes change. Opens the queue, so it is only called when the dashboard is enabled.
  watchQueues(listener: (queues: Queue[]) => void): () => void {
    listener([this.open()])
    return () => undefined
  }

  // Before Redis closes
  async onModuleDestroy(): Promise<void> {
    const queue = this.queue
    this.queue = undefined
    if (queue !== undefined) await closeQueue(queue, this.redis.client, 'delivery queue close')
  }

  private open(): Queue<DeliveryJobData> {
    if (this.queue === undefined) {
      this.queue = new Queue<DeliveryJobData>(DELIVERY_QUEUE_NAME, {
        connection: this.redis.client
      })
      // Without a listener an error of the connection would be thrown as an uncaught exception
      this.queue.on('error', error => {
        this.logger.error(`Delivery queue error: ${error.message}`)
      })
    }
    return this.queue
  }
}
