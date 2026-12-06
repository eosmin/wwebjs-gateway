import { Inject, Injectable } from '@nestjs/common'

import { isForeignKeyViolation } from '../db-errors.js'
import type { InboundHook } from '../models.js'
import { PrismaService } from '../prisma.service.js'
import { purgeInBatches } from '../purge-in-batches.js'

export interface NewInboundHook {
  sessionId: string
  name: string
  tokenHash: string
}

@Injectable()
export class InboundHooksRepository {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  // Null when the session is gone (the foreign key says so)
  async create(data: NewInboundHook): Promise<InboundHook | null> {
    try {
      return await this.prisma.inboundHook.create({ data })
    } catch (error) {
      if (isForeignKeyViolation(error)) return null
      throw error
    }
  }

  findById(id: string): Promise<InboundHook | null> {
    return this.prisma.inboundHook.findUnique({ where: { id } })
  }

  // Revoked hooks are returned too: the caller tells "revoked" from "unknown"
  findByTokenHash(tokenHash: string): Promise<InboundHook | null> {
    return this.prisma.inboundHook.findUnique({ where: { tokenHash } })
  }

  listForSession(sessionId: string): Promise<InboundHook[]> {
    return this.prisma.inboundHook.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'desc' }
    })
  }

  // The hooks that still accept requests: a revoked one no longer counts against the limit
  countActiveForSession(sessionId: string): Promise<number> {
    return this.prisma.inboundHook.count({ where: { sessionId, revokedAt: null } })
  }

  // The hooks revoked before `cutoff`; one that was never revoked has no date and is never matched
  // In batches (see `purgeInBatches`); the size is a parameter so a test can use a small one
  deleteRevokedBefore(cutoff: Date, batchSize?: number): Promise<number> {
    const where = { revokedAt: { lt: cutoff } }
    return purgeInBatches(
      async take => {
        const rows = await this.prisma.inboundHook.findMany({ where, select: { id: true }, take })
        return rows.map(row => row.id)
      },
      async ids => {
        const { count } = await this.prisma.inboundHook.deleteMany({
          where: { id: { in: ids }, ...where }
        })
        return count
      },
      batchSize
    )
  }

  // Revoking twice keeps the first date, also when two requests race; null when the hook does not
  // exist
  async revoke(id: string, at: Date): Promise<InboundHook | null> {
    await this.prisma.inboundHook.updateMany({
      where: { id, revokedAt: null },
      data: { revokedAt: at }
    })
    return this.findById(id)
  }
}
