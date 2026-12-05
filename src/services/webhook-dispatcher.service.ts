import { randomUUID } from 'node:crypto'

import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'

import { stableUuid } from '../common/lib/crypto.js'
import { withTimeout } from '../common/lib/timeout.js'
import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'
import { isUniqueViolation } from '../database/db-errors.js'
import type { Webhook } from '../database/models.js'
import { DeliveriesRepository } from '../database/repositories/deliveries.repository.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import type { EventEnvelope } from '../types/events.js'
import { ALL_EVENTS, EventBusService } from '../whatsapp/event-bus.service.js'

import {
  type DeliveryEnvelope,
  DeliveryQueueFullError,
  DeliveryQueueService
} from './delivery-queue.service.js'
import { HeldEventQueueService } from './held-event-queue.service.js'
import { WebhookMediaService } from './webhook-media.service.js'
import {
  REDACTED_EVENTS,
  payloadOptions,
  redactForStorage,
  shapeForWebhook
} from './webhook-payload.js'
import { WebhookService } from './webhook.service.js'

const NOT_QUEUED = 'The delivery could not be queued'
const NO_ROOM = 'The delivery queue had no room for it; retry the delivery once the queue drains'

const DRAIN_TIMEOUT_MS = 4500
// A database that is there but does not answer must not keep an event in memory only: past this it is
// held. Below the drain, so a shutdown during such a freeze still holds what it was dispatching.
export const WEBHOOK_LIST_TIMEOUT_MS = 3000

// `unread` names the error class of the read that failed
export type FanOutOutcome = 'done' | { unread: string }

const kindOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error)

// From the event bus to the delivery queue (TDD §6.9): one delivery per enabled webhook that wants
// the event. Deliveries are independent, so a webhook that fails here never holds back another one,
// nor the bus (which does not await its subscribers anyway).
//
// Three failures, three answers, and none loses an event silently:
// - The list of webhooks cannot be read (the database is down and the list is not in memory): the
//   whole event is held in a queue of its own and goes to its webhooks once the list can be read
//   (`fanOut`). Counted as `held`. A QR or a pairing code is not kept: it is a credential that dies
//   within a minute. That one, an event Redis does not take and one over WEBHOOK_HELD_EVENTS_MAX
//   or WEBHOOK_HELD_EVENTS_MAX_BYTES are lost, counted as `not_queued`, and the error log is all that is left.
// - The row cannot be stored (the database is down): the job is queued all the same, because the
//   receiver must not miss an event for the sake of its log. It carries a delivery id with no row;
//   the processor delivers it and its attempts have nothing to record. Counted as `unlogged`.
// - The job cannot be queued (Redis is down): the row is marked failed, so the delivery shows in the
//   dead letters and `retry` / `retry-failed` can send it from the redacted copy. Counted as
//   `not_queued`. When there is no row either, the event is lost and the error log is all that is left.
//
// A queue with no room (its budget in bytes) is not a failure of Redis: a job that fits without its
// file goes so, counted as `file_left_out`; one that does not is a dead letter, counted as
// `not_queued`, a held event included. A delivery with no row is always queued.
@Injectable()
export class WebhookDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookDispatcherService.name)
  private stop: (() => void) | undefined
  // Dispatches in flight, for the shutdown to wait for before the delivery queue closes
  private readonly inFlight = new Set<Promise<void>>()

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EventBusService) private readonly bus: EventBusService,
    @Inject(WebhookService) private readonly webhooks: WebhookService,
    @Inject(DeliveriesRepository) private readonly deliveries: DeliveriesRepository,
    @Inject(DeliveryQueueService) private readonly queue: DeliveryQueueService,
    @Inject(WebhookMediaService) private readonly media: WebhookMediaService,
    @Inject(HeldEventQueueService) private readonly held: HeldEventQueueService,
    @Inject(MetricsService) private readonly metrics: MetricsService
  ) {}

  onModuleInit(): void {
    this.stop = this.bus.subscribe(ALL_EVENTS, event => this.track(this.dispatch(event)))
  }

  onModuleDestroy(): void {
    this.stop?.()
    this.stop = undefined
  }

  // Resolves once no dispatch is left storing or queuing its deliveries, those that start while it
  // waits included. Bounded: a frozen database or a hung media download must not spend the shutdown.
  async drain(): Promise<void> {
    try {
      await withTimeout(this.settle(), DRAIN_TIMEOUT_MS, 'webhook dispatch drain')
    } catch (error: unknown) {
      const kind = error instanceof Error ? error.name : typeof error
      this.logger.error(`${this.inFlight.size} webhook dispatches did not end (${kind})`)
    }
  }

  private async settle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight])
  }

  private track(work: Promise<void>): Promise<void> {
    this.inFlight.add(work)
    const forget = (): void => {
      this.inFlight.delete(work)
    }
    void work.then(forget, forget)
    return work
  }

  // Resolves once every delivery was stored and queued, or the event was held; never rejects
  async dispatch(event: EventEnvelope): Promise<void> {
    let targets: Webhook[]
    try {
      targets = await this.targetsOf(event)
    } catch (error: unknown) {
      await this.hold(event, error)
      return
    }
    await this.spread(event, targets, false)
  }

  // The deliveries of an event that was held, for the webhooks that existed when it happened: one
  // created since is not owed it, and may belong to a session created again under the same id. The
  // delivery ids come from the event and the webhook, so a run that repeats (the process died, a job
  // could not be queued) makes no second delivery. Resolves `unread` while the list cannot be read,
  // whatever the error: reading it is not the event's to fail, and a driver error that nobody
  // classified must not spend its attempts. Throws a delivery that could not be queued.
  async fanOut(event: EventEnvelope): Promise<FanOutOutcome> {
    let targets: Webhook[]
    try {
      targets = await this.targetsOf(event)
    } catch (error: unknown) {
      return { unread: kindOf(error) }
    }
    const happened = Date.parse(event.timestamp)
    await this.spread(
      event,
      targets.filter(webhook => webhook.createdAt.getTime() <= happened),
      true
    )
    return 'done'
  }

  // A QR or a pairing code is never held, so a slow read of its webhooks is waited out
  private targetsOf(event: EventEnvelope): Promise<Webhook[]> {
    const reading = this.webhooks.forEvent(event.sessionId, event.event)
    return REDACTED_EVENTS.includes(event.event)
      ? reading
      : withTimeout(reading, WEBHOOK_LIST_TIMEOUT_MS, 'webhook list read')
  }

  private async hold(event: EventEnvelope, cause: unknown): Promise<void> {
    const results = this.metrics.metrics.webhookDeliveries
    const unread = 'The webhooks could not be read'
    if (REDACTED_EVENTS.includes(event.event)) {
      results.inc({ result: 'not_queued' })
      this.fail(event, `${unread}; a credential is not held and the event is lost`, cause)
      return
    }
    try {
      const outcome = await this.held.hold(event)
      results.inc({ result: outcome === 'held' ? 'held' : 'not_queued' })
      const then =
        outcome === 'held'
          ? 'the event is held'
          : 'the held events have no room (WEBHOOK_HELD_EVENTS_MAX, WEBHOOK_HELD_EVENTS_MAX_BYTES) and the event is lost'
      this.fail(event, `${unread}; ${then}`, cause)
    } catch (error: unknown) {
      results.inc({ result: 'not_queued' })
      this.fail(event, `${unread} and the event could not be held`, error)
    }
  }

  // Every webhook gets its try; for a held event the first delivery that could not be queued is
  // thrown once all of them have ended
  private async spread(
    event: EventEnvelope,
    targets: readonly Webhook[],
    held: boolean
  ): Promise<void> {
    // The file is downloaded once, and only when a webhook takes it inline; never rejects. Only
    // the webhooks that take it wait for it.
    const download = targets.some(webhook => webhook.mediaMode === 'inline')
      ? this.media.fetchInline(event)
      : undefined
    const ended = await Promise.allSettled(
      targets.map(async webhook =>
        this.deliver(
          webhook,
          event,
          webhook.mediaMode === 'inline' ? await download : undefined,
          held
        )
      )
    )
    const failure = ended.find(result => result.status === 'rejected')
    if (failure !== undefined) throw failure.reason
  }

  private async deliver(
    webhook: Webhook,
    event: EventEnvelope,
    inline: ReadonlyMap<string, string> | undefined,
    held: boolean
  ): Promise<void> {
    let envelope: DeliveryEnvelope
    try {
      envelope = shapeForWebhook(event, payloadOptions(webhook, this.config), inline)
    } catch (error: unknown) {
      // An event nobody can read must not stop the other webhooks, nor reject: the bus has no one to tell
      this.fail(event, `Delivery to webhook ${webhook.id} could not be built`, error)
      return
    }
    const deliveryId = held ? stableUuid(`${event.id} ${webhook.id}`) : randomUUID()
    const results = this.metrics.metrics.webhookDeliveries

    let stored = true
    try {
      const storing = this.deliveries.create({
        id: deliveryId,
        webhookId: webhook.id,
        sessionId: event.sessionId,
        event: event.event,
        seq: BigInt(event.seq),
        payload: redactForStorage(envelope)
      })
      // Held events go one at a time: a row that is never written must not stop the ones behind
      await (held ? withTimeout(storing, WEBHOOK_LIST_TIMEOUT_MS, 'held delivery insert') : storing)
    } catch (error: unknown) {
      // The run before this one stored it
      if (!(held && isUniqueViolation(error))) {
        stored = false
        results.inc({ result: 'unlogged' })
        this.fail(event, `Delivery to webhook ${webhook.id} could not be stored`, error)
      }
    }

    try {
      const outcome = await this.queue.enqueue(
        { deliveryId, webhookId: webhook.id, envelope },
        {
          inlineMedia: webhook.mediaMode === 'inline',
          ...(held ? { once: true } : {}),
          ...(stored ? {} : { unlogged: true })
        }
      )
      if (outcome === 'queued_without_file') {
        results.inc({ result: 'file_left_out' })
        this.logger.warn(
          `The delivery queue had no room for the file of delivery ${deliveryId} to webhook ${webhook.id}; it goes by reference`
        )
      }
    } catch (error: unknown) {
      const full = error instanceof DeliveryQueueFullError
      // A held event is still in its queue: the run is repeated and the row stays pending. Not for
      // a full queue, which the repeats would only outlast: the row is the copy to retry from
      if (held && !full) throw error
      results.inc({ result: 'not_queued' })
      this.fail(event, `Delivery to webhook ${webhook.id} could not be queued`, error)
      if (stored) await this.markFailed(deliveryId, event, full ? NO_ROOM : NOT_QUEUED)
    }
  }

  private async markFailed(
    deliveryId: string,
    event: EventEnvelope,
    reason: string
  ): Promise<void> {
    try {
      await this.deliveries.failUnqueued(deliveryId, reason)
    } catch (error: unknown) {
      this.fail(event, `Delivery ${deliveryId} could not be marked failed`, error)
    }
  }

  // Identifiers and the error class only: the message of an error can echo a URL or the payload
  private fail(event: EventEnvelope, what: string, error: unknown): void {
    const kind = error instanceof Error ? error.name : typeof error
    this.logger.error(
      `${what} (${event.event}, session ${event.sessionId}, seq ${event.seq}): ${kind}`
    )
  }
}
