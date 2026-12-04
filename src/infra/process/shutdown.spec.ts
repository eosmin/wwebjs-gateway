import { Logger } from '@nestjs/common'

import { HARD_EXIT_MS } from './hard-exit.js'
import { SHUTDOWN_PHASE_MS, runPhases } from './shutdown.js'

describe('the shutdown phases', () => {
  let error: jest.SpyInstance

  beforeEach(() => {
    jest.useFakeTimers()
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation()
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('together end before the hard exit, with a second to spare', () => {
    const total = Object.values(SHUTDOWN_PHASE_MS).reduce((sum, ms) => sum + ms, 0)

    expect(total).toBeLessThanOrEqual(HARD_EXIT_MS - 1000)
  })

  it('run one after the other and report a clean end', async () => {
    const order: string[] = []
    const done = runPhases([
      { name: 'first', budgetMs: 100, run: () => Promise.resolve(void order.push('first')) },
      { name: 'second', budgetMs: 100, run: () => Promise.resolve(void order.push('second')) }
    ])

    await expect(done).resolves.toBe(true)
    expect(order).toEqual(['first', 'second'])
  })

  it('leave a phase that does not end behind and run the next one', async () => {
    const next = jest.fn(() => Promise.resolve())
    const done = runPhases([
      { name: 'stuck', budgetMs: 100, run: () => new Promise<void>(() => undefined) },
      { name: 'next', budgetMs: 100, run: next }
    ])

    await jest.advanceTimersByTimeAsync(99)
    expect(next).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)

    await expect(done).resolves.toBe(false)
    expect(next).toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(expect.stringContaining('stuck'))
  })

  it('run the next phase after one that fails, and log no error message', async () => {
    const next = jest.fn(() => Promise.resolve())
    const done = runPhases([
      { name: 'broken', budgetMs: 100, run: () => Promise.reject(new Error('secret text')) },
      { name: 'next', budgetMs: 100, run: next }
    ])

    await expect(done).resolves.toBe(false)
    expect(next).toHaveBeenCalled()
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret text')
  })
})
