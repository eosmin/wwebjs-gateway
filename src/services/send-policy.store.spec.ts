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
})
