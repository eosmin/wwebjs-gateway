import { Inject, Injectable, Logger } from '@nestjs/common'

import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'

export interface WebhookPause {
  since: string
  consecutiveFailures: number
  nextAttemptAt: string
}

// The leave to send one delivery, and the way to say how it went. `release` is for a delivery that
// ended without a request; after a result it does nothing.
export interface BreakerPass {
  succeeded(): void
  failed(): void
  release(): void
}

export type Admission = { pass: BreakerPass } | { retryInMs: number }

interface Circuit {
  failures: number
  open?: { since: number; until: number; probing: boolean }
}

type Role = 'normal' | 'probe' | 'ping'

const UNUSED_PASS: BreakerPass = {
  succeeded: () => undefined,
  failed: () => undefined,
  release: () => undefined
}

// The circuit breaker of the webhooks: after WEBHOOK_BREAKER_THRESHOLD failed attempts in a row a
// webhook is paused, and one delivery per WEBHOOK_BREAKER_COOLDOWN_MS tries it until one succeeds. It
// decides only when a delivery is tried; what happens to a held one is the processor's. A ping is
// always let through. The state is memory: the gateway is one instance, and a restart tries again.
@Injectable()
export class WebhookBreaker {
  private readonly logger = new Logger(WebhookBreaker.name)
  private readonly circuits = new Map<string, Circuit>()

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(MetricsService) private readonly metrics: MetricsService
  ) {}

  admit(webhookId: string, options: { ping?: boolean } = {}): Admission {
    if (this.config.WEBHOOK_BREAKER_THRESHOLD === 0) return { pass: UNUSED_PASS }
    const circuit = this.circuitOf(webhookId)
    if (options.ping === true) return { pass: this.passFor(webhookId, circuit, 'ping') }
    const open = circuit.open
    if (open === undefined) return { pass: this.passFor(webhookId, circuit, 'normal') }
    const now = Date.now()
    if (open.probing) return { retryInMs: this.config.WEBHOOK_BREAKER_COOLDOWN_MS }
    if (now < open.until) return { retryInMs: open.until - now }
    open.probing = true
    return { pass: this.passFor(webhookId, circuit, 'probe') }
  }

  pauseOf(webhookId: string): WebhookPause | null {
    const circuit = this.circuits.get(webhookId)
    if (circuit?.open === undefined) return null
    return {
      since: new Date(circuit.open.since).toISOString(),
      consecutiveFailures: circuit.failures,
      nextAttemptAt: new Date(circuit.open.until).toISOString()
    }
  }

  // The owner resumes, changes or deletes the webhook: what was counted no longer says anything
  reset(webhookId: string): void {
    if (this.circuits.get(webhookId)?.open !== undefined) {
      this.logger.log(`Webhook ${webhookId} resumed: its owner resumed, changed or deleted it`)
    }
    this.circuits.delete(webhookId)
  }

  private circuitOf(webhookId: string): Circuit {
    let circuit = this.circuits.get(webhookId)
    if (circuit === undefined) {
      circuit = { failures: 0 }
      this.circuits.set(webhookId, circuit)
    }
    return circuit
  }

  private passFor(webhookId: string, circuit: Circuit, role: Role): BreakerPass {
    let settled = false
    // A pass of before a reset reports on a webhook that is no longer the one counted
    const settle = (report: () => void): void => {
      if (settled) return
      settled = true
      if (this.circuits.get(webhookId) === circuit) report()
    }
    return {
      succeeded: () => settle(() => this.close(webhookId, circuit)),
      failed: () => settle(() => this.count(webhookId, circuit, role)),
      release: () =>
        settle(() => {
          if (role === 'probe' && circuit.open !== undefined) circuit.open.probing = false
        })
    }
  }

  private close(webhookId: string, circuit: Circuit): void {
    if (circuit.open !== undefined) {
      this.logger.log(`Webhook ${webhookId} resumed: a delivery succeeded`)
    }
    circuit.failures = 0
    delete circuit.open
  }

  private count(webhookId: string, circuit: Circuit, role: Role): void {
    circuit.failures += 1
    const now = Date.now()
    const until = now + this.config.WEBHOOK_BREAKER_COOLDOWN_MS
    if (circuit.open === undefined) {
      if (circuit.failures < this.config.WEBHOOK_BREAKER_THRESHOLD) return
      circuit.open = { since: now, until, probing: false }
      this.logger.warn(
        `Webhook ${webhookId} paused after ${circuit.failures} failed attempts in a row: its deliveries wait, and one tries it every ${this.config.WEBHOOK_BREAKER_COOLDOWN_MS} ms (POST /v1/webhooks/${webhookId}/resume ends the pause)`
      )
    } else if (role === 'probe') {
      circuit.open.until = until
      circuit.open.probing = false
    } else {
      return
    }
    this.metrics.metrics.webhookPauses.inc()
  }
}
