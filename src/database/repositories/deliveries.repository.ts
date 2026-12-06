import { Inject, Injectable } from '@nestjs/common'

import type { DeliveryStatus, JsonInput, WebhookDelivery } from '../models.js'
import { PrismaService } from '../prisma.service.js'
import { purgeInBatches } from '../purge-in-batches.js'

export interface NewDelivery {
  // Chosen by the dispatcher, so the job can carry it even when this row could not be stored
  id?: string
  webhookId: string
  sessionId: string
  event: string
  // bigint because the column is: the service converts at the DTO boundary
  seq: bigint
  payload: JsonInput
}

// What one attempt to deliver came to. `pending` is a failed attempt that will be retried.
export interface DeliveryAttempt {
  status: DeliveryStatus
  statusCode?: number | null
  error?: string | null
}

// Deliveries created in the same millisecond are told apart by id
export interface DeliveryCursor {
  createdAt: Date
  id: string
}

export interface DeliveryFilter {
  status?: DeliveryStatus
  limit: number
  // Continue after the last delivery of the previous page
  before?: DeliveryCursor
}

@Injectable()
export class DeliveriesRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  create(data: NewDelivery): Promise<WebhookDelivery> {
    return this.prisma.webhookDelivery.create({ data })
  }

  findById(id: string): Promise<WebhookDelivery | null> {
    return this.prisma.webhookDelivery.findUnique({ where: { id } })
  }

  listForWebhook(webhookId: string, filter: DeliveryFilter): Promise<WebhookDelivery[]> {
    return this.prisma.webhookDelivery.findMany({
      where: {
        webhookId,
        status: filter.status,
        OR: filter.before && [
          { createdAt: { lt: filter.before.createdAt } },
          { createdAt: filter.before.createdAt, id: { lt: filter.before.id } }
        ]
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: filter.limit
    })
  }

  // A delivered row is final: a late result of an earlier attempt must not undo it. With
  // `expectedAttempts` (the count the row had before this attempt) the row changes only while it
  // still has that count, so a write repeated after its answer was lost counts the attempt once.
  // False when nothing changed: no such delivery, already delivered, or already counted. One
  // statement and nothing read after it: a failure it throws is a failure of the write.
  async recordAttempt(
    id: string,
    attempt: DeliveryAttempt,
    at: Date,
    expectedAttempts?: number
  ): Promise<boolean> {
    const { count } = await this.prisma.webhookDelivery.updateMany({
      where: { id, status: { not: 'success' }, attempts: expectedAttempts },
      data: {
        status: attempt.status,
        attempts: { increment: 1 },
        lastStatusCode: attempt.statusCode ?? null,
        lastError: attempt.error ?? null,
        deliveredAt: attempt.status === 'success' ? at : undefined
      }
    })
    return count > 0
  }

  // A manual retry of a dead letter: back to pending, the attempts already made stay counted. Null
  // when the delivery does not exist or is not failed, so a delivered one is never sent twice.
  async resetForRetry(id: string): Promise<WebhookDelivery | null> {
    const { count } = await this.prisma.webhookDelivery.updateMany({
      where: { id, status: 'failed' },
      data: { status: 'pending' }
    })
    return count === 0 ? null : this.findById(id)
  }

  // The job of a pending delivery could not be queued, so nothing will ever attempt it: it goes to
  // the dead letters, where it can be retried, instead of staying pending for ever
  // True when it changed the row: a delivery that finished in the meantime is left as it is
  async failUnqueued(id: string, error: string): Promise<boolean> {
    const { count } = await this.prisma.webhookDelivery.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'failed', lastError: error }
    })
    return count > 0
  }

  // The job of a pending delivery finished having sent it (the receiver answered 2xx) and its
  // result could not be written. Only a pending row changes, so a dead letter or a delivered row is
  // never overwritten; the status code is not known, and `deliveredAt` is when this was noticed.
  // True when it changed the row.
  async succeedUnrecorded(id: string, at: Date): Promise<boolean> {
    const { count } = await this.prisma.webhookDelivery.updateMany({
      where: { id, status: 'pending' },
      data: {
        status: 'success',
        attempts: { increment: 1 },
        lastStatusCode: null,
        lastError: null,
        deliveredAt: at
      }
    })
    return count > 0
  }

  // The oldest first, so a backlog is worked off in order, a page after another (`after` is the last
  // one of the page before). Only the keys: the payload is not needed.
  async listStalePending(
    cutoff: Date,
    limit: number,
    after?: DeliveryCursor
  ): Promise<DeliveryCursor[]> {
    return this.prisma.webhookDelivery.findMany({
      where: {
        status: 'pending',
        createdAt: { lt: cutoff },
        OR: after && [
          { createdAt: { gt: after.createdAt } },
          { createdAt: after.createdAt, id: { gt: after.id } }
        ]
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { createdAt: true, id: true }
    })
  }

  // In batches (see `purgeInBatches`); the size is a parameter so a test can use a small one
  deleteOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
    const where = { createdAt: { lt: cutoff } }
    return purgeInBatches(
      async take => {
        const rows = await this.prisma.webhookDelivery.findMany({
          where,
          select: { id: true },
          take
        })
        return rows.map(row => row.id)
      },
      async ids => {
        const { count } = await this.prisma.webhookDelivery.deleteMany({
          where: { id: { in: ids }, ...where }
        })
        return count
      },
      batchSize
    )
  }
}
