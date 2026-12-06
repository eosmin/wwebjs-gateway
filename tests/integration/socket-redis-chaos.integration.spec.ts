import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'
import { SocketApp, until } from '../helpers/socket-app.js'

interface Envelope {
  event: string
  seq: number
}

// Step 10.4 (debt 8.3 / 10.6 (b) and (c)): the socket of the whole application while its Redis stops,
// is killed and comes back, and under a burst. The containers are the suite's own.
describe('Socket.IO gateway against a Redis that fails (chaos)', () => {
  const harness = new SocketApp()
  let redis: ChaosContainer
  let postgres: ChaosContainer
  let key = ''

  beforeAll(async () => {
    redis = await startRedis()
    postgres = await startPostgres()
    await harness.boot(
      { RATE_LIMIT_MAX: '100000', SOCKET_MAX_QUEUED_EVENTS: '2000' },
      { DATABASE_URL: postgres.url, REDIS_URL: redis.url }
    )
    await harness.startSessions()
    key = await harness.createKey('socket chaos key', ['read', 'events'])
  }, 180_000)

  afterAll(async () => {
    await harness.shutdown().catch(() => undefined)
    await removeChaosContainers()
  }, 60_000)

  beforeEach(() => harness.watchExceptions())

  afterEach(async () => {
    harness.stopWatching()
    await redis.ensureRunning()
  }, 60_000)

  // Every state the fake client reports is one event with the next seq of the session
  // The state alternates across calls too, so no event repeats the one before it
  let emitted = 0
  const emitStates = (count: number): void => {
    for (let n = 0; n < count; n += 1) {
      emitted += 1
      harness.client().emit({
        event: 'change_state',
        data: { state: emitted % 2 === 0 ? 'CONNECTED' : 'OPENING' }
      })
    }
  }

  const collect = async (): Promise<{
    received: Envelope[]
    socket: Awaited<ReturnType<SocketApp['connected']>>
  }> => {
    const socket = await harness.connected(key)
    const received: Envelope[] = []
    socket.on('wa:event', envelope => received.push(envelope as Envelope))
    expect(await harness.send(socket, 'subscribe', { sessionId: harness.id })).toMatchObject({
      ok: true
    })
    return { received, socket }
  }

  const seqs = (events: Envelope[]): number[] =>
    events.filter(e => e.event === 'change_state').map(e => e.seq)

  it('delivers a burst to a live socket in order, without a gap, and replays the same events', async () => {
    const { received, socket } = await collect()

    emitStates(300)
    await until(() => seqs(received).length >= 300, 30_000)

    const live = seqs(received).slice(-300)
    expect(live.every((seq, index) => index === 0 || seq === (live[index - 1] ?? 0) + 1)).toBe(true)
    const first = live[0] ?? 0
    const replayed = await harness.send(socket, 'replay', {
      sessionId: harness.id,
      afterSeq: first - 1,
      limit: 500
    })
    expect(replayed).toMatchObject({ ok: true, from: first, truncated: false })
    expect(harness.exceptionsLogged()).toEqual([])
  }, 60_000)

  it('answers a replay with an error while Redis is down, and keeps the socket and the stream after the restart', async () => {
    const { received, socket } = await collect()
    emitStates(5)
    await until(() => seqs(received).length >= 5)
    const seen = Math.max(...seqs(received))

    await redis.stop()
    // The replay is refused with an answer, not with a thrown exception, and the socket stays open
    const refused = await harness.send(socket, 'replay', { sessionId: harness.id, afterSeq: seen })
    await redis.start()

    expect(refused).toMatchObject({ ok: false, error: { code: 'INTERNAL' } })
    expect(socket.connected).toBe(true)
    expect(harness.exceptionsLogged()).toEqual([])

    // An event published once Redis answers again reaches the open socket and is kept for replay: the
    // socket and the stream both survived the restart. Events emitted while Redis answers nothing are
    // lost by design (counted `not_queued`, TDD 6.9), so none is emitted before the first one lands.
    await eventually(
      () => {
        emitStates(1)
        return seqs(received).some(seq => seq > seen)
      },
      { what: 'an event to reach the open socket after the restart' }
    )
    const after = await harness.send(socket, 'replay', {
      sessionId: harness.id,
      afterSeq: seen,
      limit: 500
    })
    expect(after).toMatchObject({ ok: true, truncated: false })
    expect(after.from).toBeGreaterThan(seen)
  }, 120_000)

  it('serves a replay after Redis was killed, for what was written to disk before', async () => {
    const { received, socket } = await collect()
    emitStates(5)
    await until(() => seqs(received).length >= 5)
    const last = Math.max(...seqs(received))
    // The socket hears an event before its stream write may have ended: wait for the stream to hold
    // the last one, then for the AOF to hold the stream, and only then kill
    await eventually(
      async () =>
        (await harness.send(socket, 'replay', { sessionId: harness.id, afterSeq: last - 1 })).to ===
        last
    )
    await redis.fsync()

    await redis.kill()
    await redis.start()

    const answer = await eventually(
      async () =>
        (await harness.send(socket, 'replay', { sessionId: harness.id, afterSeq: last - 3 })).ok
    ).then(() => harness.send(socket, 'replay', { sessionId: harness.id, afterSeq: last - 3 }))
    expect(answer).toMatchObject({ ok: true, to: last, truncated: false })
    expect(socket.connected).toBe(true)
    expect(harness.exceptionsLogged()).toEqual([])
  }, 120_000)
})
