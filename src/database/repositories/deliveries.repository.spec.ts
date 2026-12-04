import type { PrismaService } from '../prisma.service.js'

import { DeliveriesRepository } from './deliveries.repository.js'

describe('DeliveriesRepository.recordAttempt', () => {
  // The processor repeats a write that failed. A write that landed and then reports the failure of
  // something after it would be made again, and count the attempt twice.
  it('does nothing after the write that could fail it', async () => {
    const updateMany = jest.fn(() => Promise.resolve({ count: 1 }))
    const findUnique = jest.fn(() => Promise.reject(new Error('pool timeout')))
    const repository = new DeliveriesRepository({
      webhookDelivery: { updateMany, findUnique }
    } as unknown as PrismaService)

    await expect(repository.recordAttempt('d1', { status: 'pending' }, new Date())).resolves.toBe(
      true
    )

    expect(findUnique).not.toHaveBeenCalled()
  })
})
