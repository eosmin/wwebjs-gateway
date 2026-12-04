import { Logger } from '@nestjs/common'

import { TEST_ENV } from '../../tests/helpers/env.js'
import { parseEnv } from '../config/env.schema.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'

import { type BreakerPass, WebhookBreaker } from './webhook-breaker.js'

const COOLDOWN_MS = 60_000
const START = Date.parse('2026-01-01T00:00:00.000Z')

describe('WebhookBreaker', () => {
  const logged: string[] = []

  beforeEach(() => {
    jest.useFakeTimers({ now: START })
    logged.length = 0
    for (const level of ['log', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(String(args[0]))
      })
    }
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  function setup(env: Record<string, string> = {}) {
    const metrics = new MetricsService()
    const config = parseEnv({ ...TEST_ENV, WEBHOOK_BREAKER_THRESHOLD: '3', ...env })
    return { breaker: new WebhookBreaker(config, metrics), metrics }
  }

  const pass = (breaker: WebhookBreaker, id = 'w1', ping = false): BreakerPass => {
    const admission = breaker.admit(id, { ping })
    if (!('pass' in admission)) throw new Error('the delivery was held')
    return admission.pass
  }
  const fail = (breaker: WebhookBreaker, times: number, id = 'w1'): void => {
    for (let index = 0; index < times; index += 1) pass(breaker, id).failed()
  }
  const pauses = async (metrics: MetricsService): Promise<number> =>
    (await metrics.metrics.webhookPauses.get()).values[0]?.value ?? 0

  it('is conservative by default: 20 failures in a row, a minute of pause, an hour held', () => {
    const config = parseEnv(TEST_ENV)

    expect(config.WEBHOOK_BREAKER_THRESHOLD).toBe(20)
    expect(config.WEBHOOK_BREAKER_COOLDOWN_MS).toBe(60_000)
    expect(config.WEBHOOK_BREAKER_MAX_HOLD_MS).toBe(3_600_000)
  })

  // A held delivery needs its row to become a dead letter: it must give up before the purge takes it
  it('refuses to hold a delivery as long as the shortest retention of the rows', () => {
    expect(() => parseEnv({ ...TEST_ENV, WEBHOOK_BREAKER_MAX_HOLD_MS: '86400001' })).toThrow()
  })

  it('pauses a webhook at the threshold of failures in a row, and says so once', async () => {
    const { breaker, metrics } = setup()
    fail(breaker, 2)
    expect(breaker.pauseOf('w1')).toBeNull()

    fail(breaker, 1)

    expect(breaker.pauseOf('w1')).toEqual({
      since: '2026-01-01T00:00:00.000Z',
      consecutiveFailures: 3,
      nextAttemptAt: '2026-01-01T00:01:00.000Z'
    })
    expect(breaker.admit('w1')).toEqual({ retryInMs: COOLDOWN_MS })
    expect(logged.filter(line => line.includes('paused'))).toHaveLength(1)
    expect(await pauses(metrics)).toBe(1)
  })

  it('starts the count again after a success', () => {
    const { breaker } = setup()
    fail(breaker, 2)
    pass(breaker).succeeded()

    fail(breaker, 2)

    expect(breaker.pauseOf('w1')).toBeNull()
  })

  it('keeps the webhooks apart', () => {
    const { breaker } = setup()
    fail(breaker, 3)

    expect(breaker.pauseOf('w2')).toBeNull()
    expect('pass' in breaker.admit('w2')).toBe(true)
  })

  it('lets one delivery through after the pause, and holds the others while it is out', () => {
    const { breaker } = setup()
    fail(breaker, 3)
    jest.advanceTimersByTime(COOLDOWN_MS)

    const probe = pass(breaker)

    expect(breaker.admit('w1')).toEqual({ retryInMs: COOLDOWN_MS })
    probe.succeeded()
    expect(breaker.pauseOf('w1')).toBeNull()
    expect('pass' in breaker.admit('w1')).toBe(true)
    expect(logged.filter(line => line.includes('resumed'))).toHaveLength(1)
  })

  it('pauses again when the probe fails, counting the new pause', async () => {
    const { breaker, metrics } = setup()
    fail(breaker, 3)
    jest.advanceTimersByTime(COOLDOWN_MS)

    pass(breaker).failed()

    expect(breaker.pauseOf('w1')).toEqual({
      since: '2026-01-01T00:00:00.000Z',
      consecutiveFailures: 4,
      nextAttemptAt: '2026-01-01T00:02:00.000Z'
    })
    expect(await pauses(metrics)).toBe(2)
  })

  it('gives the probe to the next delivery when the first one ends without a request', () => {
    const { breaker } = setup()
    fail(breaker, 3)
    jest.advanceTimersByTime(COOLDOWN_MS)

    pass(breaker).release()

    expect('pass' in breaker.admit('w1')).toBe(true)
    expect('pass' in breaker.admit('w1')).toBe(false)
  })

  it('does not lose the probe to a release after its result', () => {
    const { breaker } = setup()
    fail(breaker, 3)
    jest.advanceTimersByTime(COOLDOWN_MS)
    const probe = pass(breaker)
    probe.failed()

    probe.release()

    expect(breaker.admit('w1')).toEqual({ retryInMs: COOLDOWN_MS })
  })

  it('does not stretch the pause for the requests that were already out when it started', () => {
    const { breaker } = setup()
    const late = pass(breaker)
    fail(breaker, 3)
    jest.advanceTimersByTime(1000)

    late.failed()

    expect(breaker.pauseOf('w1')?.nextAttemptAt).toBe('2026-01-01T00:01:00.000Z')
  })

  it('always lets a ping through, and resumes the webhook when it succeeds', () => {
    const { breaker } = setup()
    fail(breaker, 3)

    pass(breaker, 'w1', true).failed()
    expect(breaker.pauseOf('w1')?.nextAttemptAt).toBe('2026-01-01T00:01:00.000Z')
    pass(breaker, 'w1', true).succeeded()

    expect(breaker.pauseOf('w1')).toBeNull()
  })

  it('resumes on request, and ignores what the requests of before report afterwards', () => {
    const { breaker } = setup()
    fail(breaker, 2)
    const before = pass(breaker)

    breaker.reset('w1')
    before.failed()
    fail(breaker, 2)

    expect(breaker.pauseOf('w1')).toBeNull()
  })

  it('never pauses with a threshold of 0', () => {
    const { breaker } = setup({ WEBHOOK_BREAKER_THRESHOLD: '0' })

    fail(breaker, 100)

    expect(breaker.pauseOf('w1')).toBeNull()
  })
})
