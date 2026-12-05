import type { JobType, Queue } from 'bullmq'
import type { Redis } from 'ioredis'

export interface DeliveryByteLimits {
  perWebhook: number
  total: number
}

export interface PendingJob {
  // Unknown for a job queued before ids named the webhook: it counts for the gateway only
  webhookId: string | undefined
  bytes: number
}

// The bytes of the jobs of a queue that take room, as this process knows them. Redis is the truth
// (the queue services read it again before they refuse anything); nothing of this is stored.
export class DeliveryLedger {
  private readonly jobs = new Map<string, PendingJob>()
  private readonly byWebhook = new Map<string, number>()
  private total = 0

  has(jobId: string): boolean {
    return this.jobs.has(jobId)
  }

  ids(): string[] {
    return [...this.jobs.keys()]
  }

  add(jobId: string, job: PendingJob): void {
    this.remove(jobId)
    this.jobs.set(jobId, job)
    this.count(job.webhookId, job.bytes)
  }

  remove(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (job === undefined) return
    this.jobs.delete(jobId)
    this.count(job.webhookId, -job.bytes)
  }

  fits({ webhookId, bytes }: PendingJob, limits: DeliveryByteLimits): boolean {
    const own = webhookId === undefined ? 0 : (this.byWebhook.get(webhookId) ?? 0)
    return own + bytes <= limits.perWebhook && this.total + bytes <= limits.total
  }

  private count(webhookId: string | undefined, bytes: number): void {
    this.total += bytes
    if (webhookId === undefined) return
    const left = (this.byWebhook.get(webhookId) ?? 0) + bytes
    if (left > 0) this.byWebhook.set(webhookId, left)
    else this.byWebhook.delete(webhookId)
  }
}

const PAGE_SIZE = 500

// Makes a ledger say what Redis holds of a queue in these states: the jobs it did not know are
// measured, without loading them, and the ones that left are forgotten. A job whose add has not
// answered (`adding`) is not touched
export async function reconcileLedger(
  ledger: DeliveryLedger,
  source: {
    queue: Pick<Queue, 'getRanges' | 'toKey'>
    redis: Pick<Redis, 'pipeline'>
    states: JobType[]
    adding: ReadonlySet<string>
    webhookIdOf: (jobId: string) => string | undefined
  }
): Promise<void> {
  const { queue, redis, states, adding, webhookIdOf } = source
  const known = ledger.ids().filter(id => !adding.has(id))
  const ids = await queue.getRanges(states, 0, -1)
  const unknown = ids.filter(id => !ledger.has(id))
  for (let start = 0; start < unknown.length; start += PAGE_SIZE) {
    const page = unknown.slice(start, start + PAGE_SIZE)
    const pipeline = redis.pipeline()
    for (const id of page) pipeline.hstrlen(queue.toKey(id), 'data')
    const answers = (await pipeline.exec()) ?? []
    answers.forEach(([error, size], index) => {
      if (error !== null) throw error
      const id = page[index]
      if (id !== undefined && Number(size) > 0) {
        ledger.add(id, { webhookId: webhookIdOf(id), bytes: Number(size) })
      }
    })
  }
  const present = new Set(ids)
  for (const id of known) if (!present.has(id)) ledger.remove(id)
}
