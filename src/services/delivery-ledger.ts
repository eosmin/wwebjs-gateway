export interface DeliveryByteLimits {
  perWebhook: number
  total: number
}

export interface PendingJob {
  // Unknown for a job queued before ids named the webhook: it counts for the gateway only
  webhookId: string | undefined
  bytes: number
}

// The bytes of the delivery jobs that have not ended, as this process knows them. Redis is the truth
// (`DeliveryQueueService` reads it again before it refuses anything); nothing of this is stored.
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
