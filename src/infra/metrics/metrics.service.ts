import { Injectable } from '@nestjs/common'
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client'

import { METRIC_DEFINITIONS, type MetricDefinition } from './metric-definitions.js'

type Definition<L extends string> = MetricDefinition & { labels: readonly L[] }

const counter = <L extends string>(registry: Registry, def: Definition<L>): Counter<L> => {
  const made = new Counter({
    name: def.name,
    help: def.help,
    labelNames: def.labels,
    registers: [registry]
  })
  for (const labels of def.seed ?? []) (made as unknown as Counter<string>).inc(labels, 0)
  return made
}

const gauge = <L extends string>(registry: Registry, def: Definition<L>): Gauge<L> =>
  new Gauge({ name: def.name, help: def.help, labelNames: def.labels, registers: [registry] })

const histogram = <L extends string>(registry: Registry, def: Definition<L>): Histogram<L> =>
  new Histogram({
    name: def.name,
    help: def.help,
    labelNames: def.labels,
    buckets: def.buckets === undefined ? undefined : [...def.buckets],
    registers: [registry]
  })

export interface Metrics {
  sessions: Gauge<'status'>
  httpRequests: Counter<'method' | 'route' | 'status'>
  httpDurationSeconds: Histogram<'method' | 'route'>
  events: Counter<'event'>
  eventsSkipped: Counter<'event'>
  orderingHeld: Counter
  orderingReordered: Counter
  orderingHoldSeconds: Histogram
  pipelineErrors: Counter<'stage'>
  sends: Counter<'result'>
  sendDurationSeconds: Histogram
  sendQueueDepth: Gauge<'session'>
  webhookDeliveries: Counter<'result'>
  webhookPauses: Counter
  webhookDurationSeconds: Histogram
  sendRefused: Counter<'reason'>
  dependencyUnavailable: Counter<'dependency'>
  waCallDurationSeconds: Histogram<'op'>
  waCallErrors: Counter<'op' | 'type'>
  watchdogRestarts: Counter
  browserRecoveries: Counter<'code'>
  authQuarantined: Counter
  logouts: Counter<'reason'>
  waWebBuild: Gauge<'version'>
  waCallHookMissing: Gauge
  waWebDrift: Counter<'kind' | 'target'>
  reconcileRecovered: Counter
  policyDecisions: Counter<'rule' | 'decision'>
  policyDelaySeconds: Histogram
  suppressedChats: Gauge
  socketConnections: Gauge
  socketDisconnects: Counter<'reason'>
  replayWriteFailures: Counter
}

export function createMetrics(registry: Registry): Metrics {
  const d = METRIC_DEFINITIONS
  return {
    sessions: gauge(registry, d.sessions),
    httpRequests: counter(registry, d.httpRequests),
    httpDurationSeconds: histogram(registry, d.httpDurationSeconds),
    events: counter(registry, d.events),
    eventsSkipped: counter(registry, d.eventsSkipped),
    orderingHeld: counter(registry, d.orderingHeld),
    orderingReordered: counter(registry, d.orderingReordered),
    orderingHoldSeconds: histogram(registry, d.orderingHoldSeconds),
    pipelineErrors: counter(registry, d.pipelineErrors),
    sends: counter(registry, d.sends),
    sendDurationSeconds: histogram(registry, d.sendDurationSeconds),
    sendQueueDepth: gauge(registry, d.sendQueueDepth),
    webhookDeliveries: counter(registry, d.webhookDeliveries),
    webhookPauses: counter(registry, d.webhookPauses),
    webhookDurationSeconds: histogram(registry, d.webhookDurationSeconds),
    sendRefused: counter(registry, d.sendRefused),
    dependencyUnavailable: counter(registry, d.dependencyUnavailable),
    waCallDurationSeconds: histogram(registry, d.waCallDurationSeconds),
    waCallErrors: counter(registry, d.waCallErrors),
    watchdogRestarts: counter(registry, d.watchdogRestarts),
    browserRecoveries: counter(registry, d.browserRecoveries),
    authQuarantined: counter(registry, d.authQuarantined),
    logouts: counter(registry, d.logouts),
    waWebBuild: gauge(registry, d.waWebBuild),
    waCallHookMissing: gauge(registry, d.waCallHookMissing),
    waWebDrift: counter(registry, d.waWebDrift),
    reconcileRecovered: counter(registry, d.reconcileRecovered),
    policyDecisions: counter(registry, d.policyDecisions),
    policyDelaySeconds: histogram(registry, d.policyDelaySeconds),
    suppressedChats: gauge(registry, d.suppressedChats),
    socketConnections: gauge(registry, d.socketConnections),
    socketDisconnects: counter(registry, d.socketDisconnects),
    replayWriteFailures: counter(registry, d.replayWriteFailures)
  }
}

// Owns its own registry (never the global one), so each application instance and each spec counts apart
@Injectable()
export class MetricsService {
  readonly registry = new Registry()
  readonly metrics: Metrics = createMetrics(this.registry)

  constructor() {
    collectDefaultMetrics({ register: this.registry })
  }

  // The body of GET /metrics
  scrape(): Promise<string> {
    return this.registry.metrics()
  }

  get contentType(): string {
    return this.registry.contentType
  }
}
