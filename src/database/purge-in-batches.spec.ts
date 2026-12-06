import { purgeInBatches } from './purge-in-batches.js'

describe('purgeInBatches', () => {
  // A table of numbered rows: the keys are read from the front and removed by value
  const table = (rows: number) => {
    const left = Array.from({ length: rows }, (_, index) => index)
    return {
      left,
      find: jest.fn((take: number) => Promise.resolve(left.slice(0, take))),
      remove: jest.fn((keys: number[]) => {
        for (const key of keys) left.splice(left.indexOf(key), 1)
        return Promise.resolve(keys.length)
      })
    }
  }

  it('removes everything in statements of at most the batch size and adds up what they removed', async () => {
    const rows = table(7)

    await expect(purgeInBatches(rows.find, rows.remove, 3)).resolves.toBe(7)

    expect(rows.left).toEqual([])
    expect(rows.remove.mock.calls.map(([keys]) => keys.length)).toEqual([3, 3, 1])
  })

  it('asks once more when the last batch was full, and stops on the empty answer', async () => {
    const rows = table(6)

    await expect(purgeInBatches(rows.find, rows.remove, 3)).resolves.toBe(6)

    expect(rows.find).toHaveBeenCalledTimes(3)
    expect(rows.remove).toHaveBeenCalledTimes(2)
  })

  it('does nothing for an empty table', async () => {
    const rows = table(0)

    await expect(purgeInBatches(rows.find, rows.remove, 3)).resolves.toBe(0)

    expect(rows.remove).not.toHaveBeenCalled()
  })

  it('keeps what earlier batches removed when a later one fails, and reports the failure', async () => {
    const rows = table(7)
    rows.remove.mockImplementationOnce(keys => {
      for (const key of keys) rows.left.splice(rows.left.indexOf(key), 1)
      return Promise.resolve(keys.length)
    })
    rows.remove.mockRejectedValueOnce(new Error('Query read timeout'))

    await expect(purgeInBatches(rows.find, rows.remove, 3)).rejects.toThrow('Query read timeout')

    expect(rows.left).toEqual([3, 4, 5, 6])
  })

  it('stops when a batch removed nothing, so rows another writer keeps cannot make it spin', async () => {
    const find = jest.fn(() => Promise.resolve([1, 2, 3]))
    const remove = jest.fn(() => Promise.resolve(0))

    await expect(purgeInBatches(find, remove, 3)).resolves.toBe(0)

    expect(remove).toHaveBeenCalledTimes(1)
  })
})
