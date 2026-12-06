import { closingOnFailure } from './chaos.js'

// A gateway whose boot fails and is left open keeps its workers reconnecting to containers that are
// gone, so Jest never exits and CI spends the whole time limit of the job
describe('closingOnFailure', () => {
  it('gives what the work returns and leaves everything open', async () => {
    const close = jest.fn(() => Promise.resolve())

    await expect(closingOnFailure(close, () => Promise.resolve('booted'))).resolves.toBe('booted')

    expect(close).not.toHaveBeenCalled()
  })

  it('closes and throws the failure of the work', async () => {
    const close = jest.fn(() => Promise.resolve())

    await expect(
      closingOnFailure(close, () => Promise.reject(new Error('no ready')))
    ).rejects.toThrow('no ready')

    expect(close).toHaveBeenCalledTimes(1)
  })

  it('keeps the failure of the work when the close fails too, and says the close failed', async () => {
    const written = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const close = (): Promise<void> => Promise.reject(new Error('close failed'))

    await expect(
      closingOnFailure(close, () => Promise.reject(new Error('no ready')))
    ).rejects.toThrow('no ready')

    expect(written).toHaveBeenCalledWith(expect.stringContaining('close failed'))
    written.mockRestore()
  })

  it('closes and throws when the work never answers within the deadline', async () => {
    const close = jest.fn(() => Promise.resolve())
    const hung = (): Promise<string> => new Promise<string>(() => undefined)

    await expect(closingOnFailure(close, hung, 20)).rejects.toThrow(/did not finish within 20 ms/)

    expect(close).toHaveBeenCalledTimes(1)
  })

  it('does not close for work that ends within the deadline, and leaves no timer behind', async () => {
    const close = jest.fn(() => Promise.resolve())
    const cleared = jest.spyOn(globalThis, 'clearTimeout')

    await expect(closingOnFailure(close, () => Promise.resolve('booted'), 60_000)).resolves.toBe(
      'booted'
    )

    expect(close).not.toHaveBeenCalled()
    expect(cleared).toHaveBeenCalledTimes(1)
    cleared.mockRestore()
  })

  it('closes and throws the failure of work that rejects before the deadline, and clears the timer', async () => {
    const close = jest.fn(() => Promise.resolve())
    const cleared = jest.spyOn(globalThis, 'clearTimeout')

    await expect(
      closingOnFailure(close, () => Promise.reject(new Error('no ready')), 60_000)
    ).rejects.toThrow('no ready')

    expect(close).toHaveBeenCalledTimes(1)
    expect(cleared).toHaveBeenCalledTimes(1)
    cleared.mockRestore()
  })
})
