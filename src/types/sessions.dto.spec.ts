import { CreateSessionBody, PairingCodeBody, SessionIdParams } from './sessions.dto.js'

describe('pairing code body', () => {
  it.each([
    { phoneNumber: '5215500000001' },
    { phoneNumber: ' 5215500000001 ', showNotification: false },
    { phoneNumber: '1234567' }
  ])('accepts %j', body => {
    expect(PairingCodeBody.safeParse(body).success).toBe(true)
  })

  it.each([
    {},
    { phoneNumber: '+5215500000001' },
    { phoneNumber: '52 155 0000 0001' },
    { phoneNumber: '123456' },
    { phoneNumber: '1234567890123456' },
    { phoneNumber: '5215500000001', showNotification: 'yes' },
    { phoneNumber: '5215500000001', intervalMs: 1000 }
  ])('refuses %j', body => {
    expect(PairingCodeBody.safeParse(body).success).toBe(false)
  })
})

describe('the id of a session', () => {
  // `probe-<random>` names the throwaway profile of the stale-login probe, which is deleted
  it.each(['probe-line', 'probe-0123456789ab', 'Probe-1', 'PROBE-x'])(
    'cannot be created with the reserved prefix: %s',
    id => {
      expect(CreateSessionBody.safeParse({ id }).success).toBe(false)
    }
  )

  it.each(['probe', 'probes-1', 'my-probe-1', 'support-line'])('can be created as %s', id => {
    expect(CreateSessionBody.safeParse({ id }).success).toBe(true)
  })

  // A session made before the prefix was reserved can still be read and deleted
  it('is still accepted in the route of a session that exists', () => {
    expect(SessionIdParams.safeParse({ sessionId: 'probe-line' }).success).toBe(true)
  })
})
