import { GatewayProcess } from '../helpers/chaos-process.js'
import {
  type ChaosContainer,
  eventually,
  removeChaosContainers,
  startPostgres,
  startRedis
} from '../helpers/chaos.js'

// Step 10.10 (TDD §6.14, boot order): the process starts against a dependency that is down or slow.
// A dependency that comes back inside its bound lets the start finish by itself; one that does not
// ends the process with a non-zero code and a line that names it, never a process half started.
describe('boot with half-dead dependencies (chaos)', () => {
  let postgres: ChaosContainer
  let redis: ChaosContainer
  const processes: GatewayProcess[] = []

  const urls = (): { DATABASE_URL: string; REDIS_URL: string } => ({
    DATABASE_URL: postgres.url,
    REDIS_URL: redis.url
  })

  beforeAll(async () => {
    postgres = await startPostgres()
    redis = await startRedis()
  }, 180_000)

  afterAll(async () => {
    await Promise.all(processes.map(gateway => gateway.dispose()))
    await removeChaosContainers()
  }, 60_000)

  // A test that failed between a stop and its start must not take the next ones down with it
  afterEach(async () => {
    await Promise.all([postgres.ensureRunning(), redis.ensureRunning()])
  }, 60_000)

  it('exits 1 and names Redis when Redis does not answer inside REDIS_CONNECT_TIMEOUT_MS', async () => {
    await redis.stop()

    const { exit, output } = await GatewayProcess.startExpectingExit(urls(), {
      REDIS_CONNECT_TIMEOUT_MS: '2000'
    })

    expect(exit.code).toBe(1)
    expect(output).toContain('Redis is not reachable')
    // The URL carries the password: only the host and the port are written
    expect(output).not.toContain(redis.url)
  }, 120_000)

  it('exits 1 and says Postgres cannot be reached when it is down for the whole retry budget', async () => {
    await postgres.stop()

    const { exit, output } = await GatewayProcess.startExpectingExit(urls())

    expect(exit.code).toBe(1)
    expect(output).toContain('Startup failed')
    // The connection string (user and password) is never in the line
    expect(output).not.toContain(postgres.url)
  }, 180_000)

  it('starts by itself when Redis comes back while the start is waiting for it', async () => {
    await redis.stop()
    const starting = GatewayProcess.start(urls(), { REDIS_CONNECT_TIMEOUT_MS: '60000' })
    processes.push(await Promise.race([starting, redis.start().then(() => starting)]))

    const gateway = processes.at(-1)
    if (gateway === undefined) throw new Error('the gateway did not start')
    await eventually(
      async () => (await gateway.request('GET', '/ready', undefined, {})).status === 200,
      {
        what: '/ready to answer 200'
      }
    )
  }, 180_000)

  it('starts by itself when Postgres comes back inside its retry budget', async () => {
    await postgres.stop()
    const starting = GatewayProcess.start(urls())
    processes.push(await Promise.race([starting, postgres.start().then(() => starting)]))

    const gateway = processes.at(-1)
    if (gateway === undefined) throw new Error('the gateway did not start')
    await eventually(
      async () => (await gateway.request('GET', '/ready', undefined, {})).status === 200,
      {
        what: '/ready to answer 200'
      }
    )
  }, 180_000)

  it('answers /health 200 and /ready 503 while a dependency is down after the start, and the process stays up', async () => {
    const gateway = await GatewayProcess.start(urls())
    processes.push(gateway)
    await redis.stop()

    await eventually(
      async () => (await gateway.request('GET', '/ready', undefined, {})).status === 503,
      {
        what: '/ready to turn 503'
      }
    )
    expect((await gateway.request('GET', '/health', undefined, {})).status).toBe(200)
    expect(gateway.hasExited()).toBe(false)
  }, 120_000)
})
