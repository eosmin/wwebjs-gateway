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
    const text = await metrics.registry.metrics()
    const found = /^nodejs_eventloop_utilization_histogram_count(?:\{[^}]*\})? (\d+)/m.exec(text)
    if (found?.[1] === undefined) throw new Error('the utilization histogram is not exported')
    return Number(found[1])
  }

  it('leaves the clock that real intervals measure with alone', async () => {
    const metrics = new MetricsService()

    jest.useFakeTimers()
    await realWait(250)
    jest.useRealTimers()
    await realWait(250)

    // About one sample for every 100 ms of the half second above
    expect(await samples(metrics)).toBeLessThan(100)
  }, 60_000)
})
