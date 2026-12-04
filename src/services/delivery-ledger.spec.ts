import { DeliveryLedger } from './delivery-ledger.js'

const LIMITS = { perWebhook: 100, total: 150 }

describe('DeliveryLedger', () => {
  it('holds each webhook to its own limit and all of them to the total', () => {
    const ledger = new DeliveryLedger()
    ledger.add('a', { webhookId: 'w1', bytes: 90 })

    expect(ledger.fits({ webhookId: 'w1', bytes: 10 }, LIMITS)).toBe(true)
    expect(ledger.fits({ webhookId: 'w1', bytes: 11 }, LIMITS)).toBe(false)
    expect(ledger.fits({ webhookId: 'w2', bytes: 60 }, LIMITS)).toBe(true)
    expect(ledger.fits({ webhookId: 'w2', bytes: 61 }, LIMITS)).toBe(false)
  })

  it('gives the room of a job back once, however often it is removed', () => {
    const ledger = new DeliveryLedger()
    ledger.add('a', { webhookId: 'w1', bytes: 90 })
    ledger.add('b', { webhookId: 'w1', bytes: 10 })

    ledger.remove('a')
    ledger.remove('a')

    expect(ledger.ids()).toEqual(['b'])
    expect(ledger.fits({ webhookId: 'w1', bytes: 90 }, LIMITS)).toBe(true)
    expect(ledger.fits({ webhookId: 'w1', bytes: 91 }, LIMITS)).toBe(false)
  })

  it('counts a job added twice under one id only once', () => {
    const ledger = new DeliveryLedger()
    ledger.add('a', { webhookId: 'w1', bytes: 60 })
    ledger.add('a', { webhookId: 'w1', bytes: 60 })

    expect(ledger.fits({ webhookId: 'w1', bytes: 40 }, LIMITS)).toBe(true)
  })

  it('counts a job whose webhook is unknown for the gateway only', () => {
    const ledger = new DeliveryLedger()
    ledger.add('old', { webhookId: undefined, bytes: 140 })

    expect(ledger.fits({ webhookId: 'w1', bytes: 10 }, LIMITS)).toBe(true)
    expect(ledger.fits({ webhookId: 'w1', bytes: 11 }, LIMITS)).toBe(false)
    ledger.remove('old')
    expect(ledger.fits({ webhookId: 'w1', bytes: 100 }, LIMITS)).toBe(true)
  })
})
