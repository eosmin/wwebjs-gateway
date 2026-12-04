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
})
