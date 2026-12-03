import { MetricsService } from '../../src/infra/metrics/metrics.service.js'

// The Node metrics keep real intervals that nothing can stop, and one of them records a sample for
// every 100 ms that `process.hrtime` says went by. With a faked hrtime in between, the next real tick
// measures the whole uptime of the machine and records millions of samples in a row: the Jest worker
// stays busy, cannot leave at the end of the run and is force exited.
describe('fake timers and the Node metrics', () => {
  const realSetTimeout = setTimeout
  const realWait = (ms: number): Promise<void> =>
    new Promise(resolve => realSetTimeout(resolve, ms))

  afterEach(() => jest.useRealTimers())

  const samples = async (metrics: MetricsService): Promise<number> => {
    const text = await metrics.registry.getSingleMetricAsString(
      'nodejs_eventloop_utilization_histogram'
    )
    const found = /^nodejs_eventloop_utilization_histogram_count(?:\{[^}]*\})? (\d+)/m.exec(text)
    if (found?.[1] === undefined) throw new Error('the utilization histogram is not exported')
    return Number(found[1])
  }

  it('leaves the clock that real intervals measure with alone', async () => {
    const metrics = new MetricsService()

    jest.useFakeTimers()
    // The interval has to tick while the timers are faked, or nothing here is exercised: wait for a
    // sample it records then. With a faked hrtime that tick measures a negative time and records none
    const before = await samples(metrics)
    let during = before
    for (let look = 0; look < 100 && during === before; look += 1) {
      await realWait(50)
      during = await samples(metrics)
    }
    jest.useRealTimers()
    await realWait(250)

    expect(during).toBeGreaterThan(before)
    // About one sample for every 100 ms that went by; a faked start gives one per 100 ms of uptime
    expect(await samples(metrics)).toBeLessThan(500)
  }, 60_000)
})
