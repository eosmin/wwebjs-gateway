import { PerformanceObserver } from 'node:perf_hooks'
import { clearInterval as clearNodeInterval } from 'node:timers'

// Node keeps every observing `PerformanceObserver` and every pending interval in lists of its own,
// outside the vm context a spec file runs in, so one that is never stopped keeps that whole context
// alive until the worker ends. The default metrics of `@prometheus-io/client` start one of each in
// every `MetricsService` and offer no way to stop them.
//
// This follows the observers and the intervals started from now on; the function it returns stops
// them. Neither kind it stops keeps a process alive. An interval that is still referenced does: it is
// left running, so that the worker cannot leave and `scripts/jest-strict.ts` reports the leak.
export function trackSpecLeftovers(): () => void {
  const prototype = PerformanceObserver.prototype
  // Read through `Reflect`: it is only ever called with the observer it was called on
  const observe = Reflect.get(prototype, 'observe')
  const observers = new Set<PerformanceObserver>()
  prototype.observe = function (
    this: PerformanceObserver,
    ...args: Parameters<PerformanceObserver['observe']>
  ): void {
    observers.add(this)
    observe.apply(this, args)
  }

  const start = globalThis.setInterval
  const intervals = new Set<NodeJS.Timeout>()
  globalThis.setInterval = (...args: Parameters<typeof start>) => {
    const interval = start(...args)
    intervals.add(interval)
    return interval
  }

  return () => {
    prototype.observe = observe
    globalThis.setInterval = start
    for (const observer of observers) observer.disconnect()
    // The one of Node: the globals of a spec file may be faked, or gone with its environment
    for (const interval of intervals) if (!interval.hasRef()) clearNodeInterval(interval)
    observers.clear()
    intervals.clear()
  }
}

// On the class of Node, which the spec files of a worker share while each has its own globals
const PENDING_RELEASE = Symbol.for('wwebjs-gateway.spec-leftovers')

// For the setup of a suite: releases what the previous spec file of this worker left and follows the
// one starting now. Not a hook of the file itself: Jest runs none in a file whose tests are all
// skipped, and one registered by the setup would run before the `afterAll` of the file. The last
// file of a worker is the only one left unreleased.
export function releaseAtNextSpecFile(): void {
  const previous = Reflect.get(PerformanceObserver, PENDING_RELEASE) as (() => void) | undefined
  previous?.()
  Reflect.set(PerformanceObserver, PENDING_RELEASE, trackSpecLeftovers())
}
