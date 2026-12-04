import type { Redis } from 'ioredis'

import { buildMessageDto } from '../../tests/helpers/fake-whatsapp-client.js'

import { PARKED_TTL_S, RedisParkedFollowers } from './event-pipeline.parked.js'
import type { ClientEvent } from './whatsapp-client.port.js'

describe('RedisParkedFollowers', () => {
  const ack: ClientEvent = {
    event: 'message_ack',
    data: { message: buildMessageDto({ id: 'm1' }), ack: 2 }
  }

  interface Chain {
    rpush: jest.Mock<Chain, [string, string]>
    expire: jest.Mock<Chain, [string, number]>
    exec: jest.Mock<Promise<[Error | null, unknown][] | null>, []>
  }

  const build = (replies: [Error | null, unknown][] | null, entries: string[] = []) => {
    const chain: Chain = {
      rpush: jest.fn((_key: string, _value: string): Chain => chain),
      expire: jest.fn((_key: string, _seconds: number): Chain => chain),
      exec: jest.fn(() => Promise.resolve(replies))
    }
    const client = {
      multi: jest.fn(() => chain),
      lrange: jest.fn(() => Promise.resolve(entries)),
      del: jest.fn(() => Promise.resolve(1))
    }
    const store = new RedisParkedFollowers(() => client as unknown as Redis, 1000)
    return { store, chain, client }
  }

  it('appends to the list of the message and lets it expire', async () => {
    const { store, chain } = build([
      [null, 1],
      [null, 1]
    ])

    await store.add('sales', 'm1', ack)

    expect(chain.rpush).toHaveBeenCalledWith('parked:sales:m1', JSON.stringify(ack))
    expect(chain.expire).toHaveBeenCalledWith('parked:sales:m1', PARKED_TTL_S)
  })

  it.each([[null], [[[new Error('OOM'), null]] satisfies [Error, null][]]])(
    'rejects a write that Redis refused',
    async replies => {
      const { store } = build(replies)

      await expect(store.add('sales', 'm1', ack)).rejects.toThrow()
    }
  )

  it('reads the events back in order and leaves out what it did not write', async () => {
    const { store } = build(null, [
      JSON.stringify(ack),
      'not json',
      JSON.stringify({ event: 'qr', data: {} }),
      JSON.stringify({ ...ack, data: { message: { id: 'm1' }, ack: 3 } })
    ])

    const events = await store.list('sales', 'm1')

    expect(events.map(event => event.event)).toEqual(['message_ack', 'message_ack'])
  })

  it('removes the lists of the messages', async () => {
    const { store, client } = build(null)

    await store.remove('sales', ['m1', 'm2'])

    expect(client.del).toHaveBeenCalledWith('parked:sales:m1', 'parked:sales:m2')
  })
})
