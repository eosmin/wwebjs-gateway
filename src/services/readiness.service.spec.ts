import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Logger } from '@nestjs/common'
import { HealthCheckService, TerminusModule } from '@nestjs/terminus'
import { Test, type TestingModule } from '@nestjs/testing'

import { APP_CONFIG } from '../config/config.module.js'
import { PrismaService } from '../database/prisma.service.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import { RedisService } from '../infra/redis/redis.service.js'

import { ReadinessService } from './readiness.service.js'

describe('ReadinessService', () => {
  const queryRaw = jest.fn()
  const ping = jest.fn()
  let moduleRef: TestingModule
  let dataPath: string
  let service: ReadinessService
  let metrics: MetricsService
  // Terminus times a check out with `AbortSignal.timeout`, which fake timers do not reach. The test
  // owns every deadline, so a loaded machine cannot let a check that answers run out of time
  let deadlines: { ms: number; expire: () => void }[]
  let deadlineSpy: jest.SpyInstance

  const unavailable = async (): Promise<Record<string, number>> =>
    Object.fromEntries(
      (await metrics.metrics.dependencyUnavailable.get()).values.map(value => [
        String(value.labels.dependency),
        value.value
      ])
    )

  beforeEach(async () => {
    deadlines = []
    deadlineSpy = jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController()
      deadlines.push({ ms, expire: () => controller.abort(new Error('deadline')) })
      return controller.signal
    })
    dataPath = await mkdtemp(join(tmpdir(), 'wwebjs-ready-'))
    queryRaw.mockReset().mockResolvedValue([{ secret: 'must not reach the result' }])
    ping.mockReset().mockResolvedValue('PONG')
    moduleRef = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: false })],
      providers: [
        ReadinessService,
        { provide: PrismaService, useValue: { $queryRaw: queryRaw } },
        { provide: RedisService, useValue: { client: { ping } } },
        { provide: APP_CONFIG, useValue: { WWEBJS_DATA_PATH: dataPath } },
        MetricsService
      ]
    }).compile()
    await moduleRef.init()
    service = moduleRef.get(ReadinessService)
    metrics = moduleRef.get(MetricsService)
  })

  afterEach(async () => {
    deadlineSpy.mockRestore()
    await moduleRef.close()
    await rm(dataPath, { recursive: true, force: true })
  })

  it('is ok when both dependencies answer, and shows nothing the pings returned', async () => {
    const result = await service.readiness()

    expect(result).toMatchObject({
      status: 'ok',
      details: {
        postgres: { status: 'up' },
        redis: { status: 'up' },
        dataPath: { status: 'up' }
      }
    })
    expect(JSON.stringify(result)).not.toContain('must not reach the result')
  })

  it('counts every check that finds a dependency down, by dependency', async () => {
    await service.readiness()
    // Seeded at 0, so the first failure already shows as an increase
    expect(await unavailable()).toEqual({ postgres: 0, redis: 0, dataPath: 0 })

    jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    queryRaw.mockRejectedValue(new Error('down'))
    await service.readiness()
    await service.readiness()
    queryRaw.mockResolvedValue([])
    ping.mockRejectedValue(new Error('down'))
    await service.readiness()

    expect(await unavailable()).toEqual({ postgres: 2, redis: 1, dataPath: 0 })
  })

  it('answers shutting_down at once after beginShutdown, without probing anything', async () => {
    service.beginShutdown()
    queryRaw.mockClear()
    ping.mockClear()

    const result = await service.readiness()

    expect(result.status).toBe('shutting_down')
    expect(queryRaw).not.toHaveBeenCalled()
    expect(ping).not.toHaveBeenCalled()
    // Liveness stays up: the process is not dead, it is stopping
    expect((await service.liveness()).status).toBe('ok')
  })

  it('names the folder of the saved logins when it is gone, and shows no path', async () => {
    await rm(dataPath, { recursive: true, force: true })

    const result = await service.readiness()

    expect(result.status).toBe('error')
    expect(result.error).toHaveProperty('dataPath')
    expect(result.info).toHaveProperty('postgres')
    expect(JSON.stringify(result)).not.toContain(dataPath)
  })

  it.each([
    ['postgres', () => queryRaw.mockRejectedValue(new Error('connection refused')), 'redis'],
    ['redis', () => ping.mockRejectedValue(new Error('connection refused')), 'postgres']
  ])('names %s as the indicator that is down', async (down, breakIt, up) => {
    breakIt()

    const result = await service.readiness()

    expect(result.status).toBe('error')
    expect(result.error).toHaveProperty(down)
    expect(result.info).toHaveProperty(up)
  })

  it('never shows the failure message: it can carry hosts, ports and users', async () => {
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3:5432 user=gateway'))
    ping.mockRejectedValue(new Error('NOAUTH redis.internal:6379'))

    const body = JSON.stringify(await service.readiness())

    expect(body).not.toMatch(/10\.1\.2\.3|ECONNREFUSED|gateway|redis\.internal|NOAUTH|message/)
  })

  it('counts a dependency that does not answer in time as down', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    // The deadline of a check is taken right before the check runs: the last one is the one of Redis
    ping.mockImplementation(() => {
      const own = deadlines.at(-1)
      queueMicrotask(() => own?.expire())
      return new Promise(() => undefined)
    })

    const result = await service.readiness()

    expect(result).toMatchObject({
      status: 'error',
      error: { redis: { status: 'down' } },
      info: { postgres: { status: 'up' }, dataPath: { status: 'up' } }
    })
    expect(deadlines.map(deadline => deadline.ms)).toEqual([2000, 2000, 2000])
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      'Health check failed: redis (timeout of 2000ms exceeded)'
    )
  })

  describe('logging', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

    beforeEach(() => warn.mockClear())
    afterAll(() => warn.mockRestore())

    it('logs the name and the reason of what is down, and only there', async () => {
      queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3:5432'))

      const result = await service.readiness()

      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toBe(
        'Health check failed: postgres (connect ECONNREFUSED 10.1.2.3:5432)'
      )
      expect(JSON.stringify(result)).not.toContain('10.1.2.3')
    })

    it('does not log a healthy check or a shutdown', async () => {
      await service.readiness()
      await moduleRef.close()
      await service.readiness()

      expect(warn).not.toHaveBeenCalled()
    })
  })

  it('lets an error that is not a failed check through', async () => {
    const health = moduleRef.get(HealthCheckService)
    jest.spyOn(health, 'check').mockRejectedValue(new Error('boom'))

    await expect(service.readiness()).rejects.toThrow('boom')
  })

  it('answers liveness without touching Postgres or Redis', async () => {
    queryRaw.mockRejectedValue(new Error('down'))
    ping.mockRejectedValue(new Error('down'))

    expect(await service.liveness()).toMatchObject({ status: 'ok' })
    expect(queryRaw).not.toHaveBeenCalled()
    expect(ping).not.toHaveBeenCalled()
  })

  it('reports shutting_down once the shutdown has begun, for both probes', async () => {
    await moduleRef.close()

    expect(await service.readiness()).toMatchObject({ status: 'shutting_down' })
    expect(await service.liveness()).toMatchObject({ status: 'shutting_down' })
  })
})
