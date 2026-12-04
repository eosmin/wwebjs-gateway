import type { RedisService } from '../infra/redis/redis.service.js'

import { RedisPolicyStateStore } from './send-policy.store.js'

describe('RedisPolicyStateStore', () => {
  // A command given to a disconnected client waits in its offline queue, so every message of an
  // outage would pile up there and hold the stream until its timeout
  it('refuses at once to hold a message while Redis is not connected', async () => {
    const evaluate = jest.fn()
    const store = new RedisPolicyStateStore({
      client: { status: 'reconnecting', eval: evaluate }
    } as unknown as RedisService)

    await expect(store.holdOptOut('s1', 'member', 10)).rejects.toThrow('not connected')
    expect(evaluate).not.toHaveBeenCalled()
  })

  it('refuses at once to release a held message while Redis is not connected', async () => {
    const srem = jest.fn()
    const store = new RedisPolicyStateStore({
      client: { status: 'reconnecting', srem }
    } as unknown as RedisService)

    await expect(store.releaseOptOuts('s1', ['member'])).rejects.toThrow('not connected')
    expect(srem).not.toHaveBeenCalled()
  })

  it.each([
    [2, 'added'],
    [1, 'present'],
    [0, 'full']
  ])('reads the answer %i of the script as %s', async (answer, result) => {
    const store = new RedisPolicyStateStore({
      client: { status: 'ready', eval: jest.fn(() => Promise.resolve(answer)) }
    } as unknown as RedisService)

    await expect(store.holdOptOut('s1', 'member', 10)).resolves.toBe(result)
  })
})
