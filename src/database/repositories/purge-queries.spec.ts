import type { PrismaService } from '../prisma.service.js'

import { DeliveriesRepository } from './deliveries.repository.js'
import { IdempotencyRepository } from './idempotency.repository.js'
import { InboundHooksRepository } from './inbound-hooks.repository.js'
import { MessagesRepository } from './messages.repository.js'

const CUTOFF = new Date('2026-01-01T00:00:00Z')

// What the purges ask of the database, without one: the size of each read, that the delete is tied
// to the keys read, and that it carries the condition again (a row must never go on the word of a
// read that is older than the delete)
const model = <Key>(keys: Key[][]) => {
  const queue = [...keys]
  return {
    findMany: jest.fn((_args: unknown) => Promise.resolve(queue.shift() ?? [])),
    deleteMany: jest.fn((_args: unknown) => Promise.resolve({ count: 2 }))
  }
}
const asPrisma = (value: object): PrismaService => value as PrismaService // reason: only the model under test is used

describe('purges delete in batches of the size asked', () => {
  it('deliveries: reads `take` ids, deletes by them under the same condition', async () => {
    const webhookDelivery = model([[{ id: 'a' }, { id: 'b' }], []])
    const repository = new DeliveriesRepository(asPrisma({ webhookDelivery }))

    await expect(repository.deleteOlderThan(CUTOFF, 2)).resolves.toBe(2)

    expect(webhookDelivery.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2, where: { createdAt: { lt: CUTOFF } } })
    )
    expect(webhookDelivery.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b'] }, createdAt: { lt: CUTOFF } }
    })
  })

  it('inbound hooks: reads `take` ids, deletes by them under the same condition', async () => {
    const inboundHook = model([[{ id: 'a' }, { id: 'b' }], []])
    const repository = new InboundHooksRepository(asPrisma({ inboundHook }))

    await expect(repository.deleteRevokedBefore(CUTOFF, 2)).resolves.toBe(2)

    expect(inboundHook.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2, where: { revokedAt: { lt: CUTOFF } } })
    )
    expect(inboundHook.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['a', 'b'] }, revokedAt: { lt: CUTOFF } }
    })
  })

  it('idempotency keys: deletes by the composite keys read, under the same condition', async () => {
    const keys = [
      { sessionId: 's1', key: 'a' },
      { sessionId: 's2', key: 'a' }
    ]
    const idempotencyKey = model([keys, []])
    const repository = new IdempotencyRepository(asPrisma({ idempotencyKey }))

    await expect(repository.deleteOlderThan(CUTOFF, 2)).resolves.toBe(2)

    expect(idempotencyKey.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2 }))
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: { OR: keys, createdAt: { lt: CUTOFF } }
    })
  })

  it('messages: never deletes by keys alone, so a message held again is kept', async () => {
    const keys = [
      { sessionId: 's1', id: 'm1' },
      { sessionId: 's1', id: 'm2' }
    ]
    const storedMessage = model([keys, []])
    const repository = new MessagesRepository(asPrisma({ storedMessage }))

    await expect(repository.deleteOlderThan(CUTOFF, 2)).resolves.toBe(2)

    const expired = {
      receivedAt: { lt: CUTOFF },
      OR: [{ emittedAt: { not: null } }, { direction: 'out' }]
    }
    expect(storedMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2, where: expired })
    )
    expect(storedMessage.deleteMany).toHaveBeenCalledWith({
      where: { AND: [expired, { OR: keys }] }
    })
  })

  it('goes on while a batch is full and stops at a short one', async () => {
    const full = [{ id: 'a' }, { id: 'b' }]
    const webhookDelivery = model([full, full, [{ id: 'c' }]])
    const repository = new DeliveriesRepository(asPrisma({ webhookDelivery }))

    await repository.deleteOlderThan(CUTOFF, 2)

    expect(webhookDelivery.deleteMany).toHaveBeenCalledTimes(3)
  })
})
