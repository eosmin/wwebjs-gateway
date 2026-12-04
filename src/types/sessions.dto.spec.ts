import { CreateSessionBody, SessionIdParams } from './sessions.dto.js'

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
