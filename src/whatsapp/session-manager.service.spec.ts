import { AsyncLocalStorage } from 'node:async_hooks'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Logger } from '@nestjs/common'

import { TEST_ENV } from '../../tests/helpers/env.js'
import {
  FakeWhatsAppClient,
  FakeWhatsAppClientFactory
} from '../../tests/helpers/fake-whatsapp-client.js'
import { ConflictError, NotFoundError } from '../common/errors.js'
import { parseEnv } from '../config/env.schema.js'
import type { Session } from '../database/models.js'
import type {
  NewSession,
  SessionPatch,
  SessionsRepository
} from '../database/repositories/sessions.repository.js'
import { MetricsService } from '../infra/metrics/metrics.service.js'
import type { RedisService } from '../infra/redis/redis.service.js'
import type { SessionStatus } from '../types/dto.js'

import type { EventPipelineService } from './event-pipeline.service.js'
import { wasQuarantinedWithin } from './saved-login.js'
import {
  SHUTDOWN_SAVE_MS,
  SHUTDOWN_SESSIONS_MS,
  SessionManager,
  type RunRef
} from './session-manager.service.js'
import { WaAuthStalledError, WaOperationError, WaProfileLockedError } from './wa-errors.js'

const NOW = new Date('2026-10-28T12:00:00.000Z')
const ID = 'support-line'
// What the fake client answers to getClientInfo
const PHONE = '5215500000001'

function buildRow(overrides: Partial<Session> & { id: string }): Session {
  return {
    name: null,
    status: 'created',
    phoneNumber: null,
    pushName: null,
    autoStart: true,
    settings: {},
    createdAt: NOW,
    updatedAt: NOW,
    lastConnectedAt: null,
    lastEventAt: null,
    linkedAt: null,
    lastError: null,
    seqHighWater: 0n,
    ...overrides
  }
}

// The part of SessionsRepository the manager uses, kept in memory
class MemorySessions {
  readonly rows = new Map<string, Session>()

  readonly findById = jest.fn((id: string) => {
    const row = this.rows.get(id)
    return Promise.resolve(row ? { ...row } : null)
  })
  readonly create = jest.fn((data: NewSession) => {
    const row = buildRow({ id: data.id, autoStart: data.autoStart ?? true })
    this.rows.set(row.id, row)
    return Promise.resolve({ ...row })
  })
  readonly list = jest.fn(() => Promise.resolve([...this.rows.values()].map(row => ({ ...row }))))
  readonly update = jest.fn((id: string, patch: SessionPatch): Promise<Session | null> => {
    const row = this.rows.get(id)
    if (!row) return Promise.resolve(null)
    const entries = Object.entries(patch as Record<string, unknown>)
    Object.assign(row, Object.fromEntries(entries.filter(([, value]) => value !== undefined)))
    return Promise.resolve({ ...row })
  })
  readonly delete = jest.fn((id: string) => Promise.resolve(this.rows.delete(id)))

  seed(overrides: Partial<Session> & { id: string }): Session {
    const row = buildRow(overrides)
    this.rows.set(row.id, row)
    return row
  }
}

interface Published {
  sessionId: string
  event: string
  data: { status: SessionStatus; previous: SessionStatus; reason?: string }
}

interface Built {
  manager: SessionManager
  sessions: MemorySessions
  factory: FakeWhatsAppClientFactory
  // open/initialize/close/destroy in the order they happened
  trail: string[]
  metrics: MetricsService
  published: Published[]
  pipeline: {
    open: jest.Mock
    close: jest.Mock
    closeAll: jest.Mock
    publish: jest.Mock
    forget: jest.Mock
  }
  redis: { scan: jest.Mock; del: jest.Mock }
  gauge(status: SessionStatus): Promise<number | undefined>
}

function build(
  env: Record<string, string> = {},
  behavior: {
    initializeFails?: boolean
    initialize?: (sessionId: string) => Promise<void>
    factoryThrows?: boolean
  } = {}
): Built {
  const sessions = new MemorySessions()
  const factory = new FakeWhatsAppClientFactory()
  const trail: string[] = []
  const published: Published[] = []
  const pipeline = {
    open: jest.fn((sessionId: string) => {
      trail.push(`open:${sessionId}`)
      return Promise.resolve()
    }),
    close: jest.fn((sessionId: string) => {
      trail.push(`close:${sessionId}`)
      return Promise.resolve()
    }),
    closeAll: jest.fn(() => {
      trail.push('closeAll')
      return Promise.resolve()
    }),
    forget: jest.fn(),
    publish: jest.fn((sessionId: string, event: string, data: Published['data']) => {
      published.push({ sessionId, event, data })
      return Promise.resolve()
    })
  }
  const redis = {
    scan: jest.fn((_cursor: string, _match: string, pattern: string) =>
      Promise.resolve(['0', pattern === `dedupe:${ID}:*` ? [`dedupe:${ID}:message:a`] : []])
    ),
    del: jest.fn(() => Promise.resolve(2))
  }
  const metrics = new MetricsService()
  const manager = new SessionManager(
    parseEnv({ ...TEST_ENV, WWEBJS_DATA_PATH: dataPath, ...env }),
    sessions as unknown as SessionsRepository,
    pipeline as unknown as EventPipelineService,
    { client: redis } as unknown as RedisService,
    metrics,
    (sessionId, options) => {
      trail.push(`create:${sessionId}`)
      if (behavior.factoryThrows) throw new Error('no factory')
      const client = new FakeWhatsAppClient(sessionId, options)
      factory.clients.push(client)
      client.script('initialize', () => {
        trail.push(`initialize:${sessionId}`)
        if (behavior.initialize) return behavior.initialize(sessionId)
        return behavior.initializeFails
          ? Promise.reject(new WaOperationError('no chromium'))
          : Promise.resolve()
      })
      return client
    }
  )
  return {
    manager,
    sessions,
    factory,
    trail,
    metrics,
    published,
    pipeline,
    redis,
    async gauge(status) {
      const metric = await metrics.metrics.sessions.get()
      return metric.values.find(value => value.labels['status'] === status)?.value
    }
  }
}

const flush = (): Promise<void> => jest.advanceTimersByTimeAsync(0)

// Holds the next write of a session row until `release` is called, so a test can queue commands and
// events behind a handler that is in flight
function holdNextUpdate(sessions: MemorySessions): () => void {
  let release: () => void = () => undefined
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const real = sessions.update.getMockImplementation()
  if (!real) throw new Error('update has no implementation')
  sessions.update.mockImplementationOnce(async (id, patch) => {
    await gate
    return real(id, patch)
  })
  return release
}

// Moves fake time until the manager has made another client, failing instead of spinning for ever
async function untilNextClient(built: Built, before: number, maxMs = 400_000): Promise<number> {
  let waited = 0
  while (built.factory.clients.length === before) {
    if (waited >= maxMs) throw new Error('the manager did not reconnect')
    await jest.advanceTimersByTimeAsync(500)
    waited += 500
  }
  return waited
}

// Starts the session and returns the client the manager made for it
async function startSession(built: Built, id = ID): Promise<FakeWhatsAppClient> {
  await built.manager.start(id)
  const client = built.factory.clientFor(id)
  if (!client) throw new Error('no client')
  return client
}

async function makeReady(built: Built, client: FakeWhatsAppClient): Promise<void> {
  client.emit({ event: 'authenticated', data: {} })
  client.emit({ event: 'ready', data: {} })
  await flush()
  expect(built.manager.status(client.sessionId)).toBe('ready')
}

const statusesOf = (built: Built): SessionStatus[] => built.published.map(item => item.data.status)

let errorLog: jest.SpyInstance
// Where the manager looks for saved logins: a folder of its own for every test
let dataPath: string
// Fake timers replace setImmediate; the files are real, so a test waits for them with this one
const realImmediate = setImmediate
const realNow = Date.now.bind(Date)

beforeEach(() => {
  dataPath = mkdtempSync(join(tmpdir(), 'session-manager-'))
  jest.useFakeTimers({ now: NOW })
  jest.spyOn(Logger.prototype, 'warn').mockImplementation()
  errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation()
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
  rmSync(dataPath, { recursive: true, force: true })
})

describe('SessionManager create and start', () => {
  it('creates the row and answers 409 for an id that exists', async () => {
    const built = build()
    await expect(built.manager.create(ID, { autoStart: false })).resolves.toMatchObject({
      id: ID,
      autoStart: false
    })
    expect(built.manager.status(ID)).toBe('created')
    await expect(built.manager.create(ID)).rejects.toMatchObject({
      code: 'SESSION_ALREADY_EXISTS'
    })
  })

  it('opens the pipeline before the browser starts and announces the status', async () => {
    const built = build()
    await built.manager.create(ID)
    await startSession(built)
    await flush()

    expect(built.trail).toEqual([`create:${ID}`, `open:${ID}`, `initialize:${ID}`])
    expect(built.manager.status(ID)).toBe('starting')
    expect(built.published).toEqual([
      { sessionId: ID, event: 'session_status', data: { status: 'starting', previous: 'created' } }
    ])
    expect(built.pipeline.open).toHaveBeenCalledWith(ID, expect.anything(), {
      orderingEnabled: true
    })
  })

  // The listeners of a browser keep the async context they were made in, and `nestjs-pino` keeps
  // the request there: every line of the browser would carry the `req` of the first start
  it('makes the browser outside the context of the request that asked for it', async () => {
    const request = new AsyncLocalStorage<string>()
    const seen: (string | undefined)[] = []
    const built = build(
      {},
      {
        initialize: () => {
          seen.push(request.getStore())
          return Promise.resolve()
        }
      }
    )
    built.sessions.seed({ id: ID })
    jest.mocked(built.pipeline.open).mockImplementationOnce(() => {
      seen.push(request.getStore())
      return Promise.resolve()
    })

    await request.run('POST /start', () => built.manager.start(ID))
    await flush()

    expect(seen).toEqual([undefined, undefined])
  })

  it('hands the ordering switch of the session settings to the pipeline', async () => {
    const built = build()
    built.sessions.seed({ id: ID, settings: { ordering: { enabled: false } } })
    await built.manager.start(ID)
    expect(built.pipeline.open).toHaveBeenCalledWith(ID, expect.anything(), {
      orderingEnabled: false
    })
  })

  it('logs in with a phone number when asked to', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    await built.manager.start(ID, { pairingPhoneNumber: '5215512345678' })
    expect(built.factory.clientFor(ID)?.options).toEqual({
      pairWithPhoneNumber: { phoneNumber: '5215512345678' }
    })
  })

  it('leaves a session that is already running alone', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    await built.manager.start(ID)
    await built.manager.start(ID)
    expect(built.factory.clients).toHaveLength(1)
  })

  it('answers 404 for a session that does not exist', async () => {
    const built = build()
    await expect(built.manager.start('ghost')).rejects.toBeInstanceOf(NotFoundError)
    expect(() => built.manager.status('ghost')).toThrow(NotFoundError)
  })

  it('refuses a new session once MAX_SESSIONS are running', async () => {
    const built = build({ MAX_SESSIONS: '1' })
    built.sessions.seed({ id: 'a' })
    built.sessions.seed({ id: 'b' })
    await built.manager.start('a')

    await expect(built.manager.create('c')).rejects.toMatchObject({ code: 'MAX_SESSIONS_REACHED' })
    await expect(built.manager.start('b')).rejects.toMatchObject({ code: 'MAX_SESSIONS_REACHED' })
    // The one that runs is not counted against itself
    await expect(built.manager.start('a')).resolves.toMatchObject({ id: 'a' })

    await built.manager.stop('a')
    await expect(built.manager.start('b')).resolves.toMatchObject({ id: 'b' })
  })
})

describe('SessionManager status machine', () => {
  it('follows the events of the client and persists each status', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)

    client.emit({ event: 'qr', data: { qr: 'qr-text' } })
    await flush()
    expect(built.manager.status(ID)).toBe('qr')
    expect(built.manager.qr(ID)).toBe('qr-text')
    expect(built.sessions.rows.get(ID)?.status).toBe('qr')

    client.emit({ event: 'authenticated', data: {} })
    await flush()
    expect(built.manager.status(ID)).toBe('authenticating')
    expect(built.manager.qr(ID)).toBeUndefined()

    client.emit({ event: 'ready', data: {} })
    await flush()
    expect(built.manager.status(ID)).toBe('ready')
    expect(statusesOf(built)).toEqual(['starting', 'qr', 'authenticating', 'ready'])
    expect(built.published.map(item => item.data.previous)).toEqual([
      'created',
      'starting',
      'qr',
      'authenticating'
    ])
  })

  it('caches a new QR code without announcing a status that did not change', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    client.emit({ event: 'qr', data: { qr: 'first' } })
    client.emit({ event: 'qr', data: { qr: 'second' } })
    await flush()
    expect(built.manager.qr(ID)).toBe('second')
    expect(statusesOf(built)).toEqual(['starting', 'qr'])
  })

  it('moves to pairing_code when a pairing code is ready', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    client.emit({ event: 'code', data: { code: 'ABCD-1234' } })
    await flush()
    expect(built.manager.status(ID)).toBe('pairing_code')
  })

  it.each([
    ['qr', { event: 'qr', data: { qr: 'q' } }],
    ['pairing_code', { event: 'code', data: { code: 'ABCD-1234' } }],
    ['authenticating', { event: 'authenticated', data: {} }]
  ] as const)(
    'clears the last error of an earlier failure once the session reaches %s',
    async (status, event) => {
      const built = build()
      built.sessions.seed({ id: ID, lastError: 'initialize failed (WaOperationError)' })
      const client = await startSession(built)
      client.emit(event)
      await flush()

      expect(built.manager.status(ID)).toBe(status)
      expect(built.sessions.rows.get(ID)?.lastError).toBeNull()
    }
  )

  it('stores the account on ready and clears the last error', async () => {
    const built = build()
    built.sessions.seed({ id: ID, lastError: 'old' })
    const client = await startSession(built)
    await makeReady(built, client)

    expect(built.sessions.rows.get(ID)).toMatchObject({
      status: 'ready',
      phoneNumber: PHONE,
      pushName: 'Fake',
      lastConnectedAt: NOW,
      linkedAt: NOW,
      lastError: null
    })
  })

  it('keeps the first linkedAt across later readies', async () => {
    const built = build()
    const linkedAt = new Date('2026-01-01T00:00:00.000Z')
    built.sessions.seed({ id: ID, linkedAt })
    const client = await startSession(built)
    await makeReady(built, client)
    expect(built.sessions.rows.get(ID)?.linkedAt).toEqual(linkedAt)
  })

  it('is ready even when the account cannot be read', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    client.failNext('getClientInfo', new WaOperationError('boom'))
    await makeReady(built, client)
    expect(built.sessions.rows.get(ID)).toMatchObject({ status: 'ready', phoneNumber: null })
  })

  it('applies the flags of the session settings on ready, skipping the ones not set', async () => {
    const built = build()
    built.sessions.seed({
      id: ID,
      settings: { autoDownloadAudio: true, autoDownloadPhotos: false, backgroundSync: true }
    })
    const client = await startSession(built)
    client.failNext('setAutoDownloadAudio', new WaOperationError('boom'))
    await makeReady(built, client)

    expect(client.callsOf('setAutoDownloadAudio')[0]?.args).toEqual([true])
    expect(client.callsOf('setAutoDownloadPhotos')[0]?.args).toEqual([false])
    expect(client.callsOf('setBackgroundSync')[0]?.args).toEqual([true])
    expect(client.callsOf('setAutoDownloadVideos')).toHaveLength(0)
    expect(client.callsOf('setAutoDownloadDocuments')).toHaveLength(0)
  })

  it('ignores settings that do not match the expected shape', async () => {
    const built = build()
    built.sessions.seed({ id: ID, settings: { ordering: 'yes', autoDownloadAudio: 'maybe' } })
    const client = await startSession(built)
    await makeReady(built, client)
    expect(client.callsOf('setAutoDownloadAudio')).toHaveLength(0)
    expect(built.pipeline.open).toHaveBeenCalledWith(ID, expect.anything(), {
      orderingEnabled: true
    })
  })

  it('fails without retrying when the saved session is refused', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    client.emit({ event: 'auth_failure', data: { message: 'bad session' } })
    await flush()

    expect(built.manager.status(ID)).toBe('failed')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('auth failure')
    expect(client.callsOf('destroy')).toHaveLength(1)
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.factory.clients).toHaveLength(1)
  })

  it('goes back to created on a LOGOUT, forgets the account and does not retry', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE, pushName: 'Fake' })
    const client = await startSession(built)
    await makeReady(built, client)

    client.emit({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await flush()

    expect(built.manager.status(ID)).toBe('created')
    expect(built.sessions.rows.get(ID)).toMatchObject({
      status: 'created',
      autoStart: false,
      phoneNumber: null,
      pushName: null,
      linkedAt: null
    })
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.factory.clients).toHaveLength(1)
  })

  it('moves the saved login to quarantine after a LOGOUT, once the browser is gone', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    seedLogin(ID, 'secret-token')
    const client = await startSession(built)
    await makeReady(built, client)
    let movedBeforeDestroy = true
    client.script('destroy', () => {
      movedBeforeDestroy = !existsSync(join(dataPath, `session-${ID}`))
      return Promise.resolve()
    })

    client.emit({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await until(() => quarantined().length === 1)

    expect(movedBeforeDestroy).toBe(false)
    expect(client.callsOf('discardAuth')).toHaveLength(0)
    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    expect(
      readFileSync(
        join(dataPath, '.quarantine', quarantined()[0] ?? '', 'Default', 'Cookies'),
        'utf8'
      )
    ).toBe('secret-token')
    expect(built.manager.status(ID)).toBe('created')
  })

  // The cap of one automatic quarantine per day is for stalled logins: an unlink does not use it up
  it('does not count the quarantine of a LOGOUT as an automatic one', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    seedLogin(ID, 'secret-token')
    const client = await startSession(built)
    await makeReady(built, client)

    client.emit({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await until(() => quarantined().length === 1)

    await expect(wasQuarantinedWithin(dataPath, ID, 86_400_000, new Date())).resolves.toBe(false)
  })

  it('keeps the login of a LOGOUT that cannot be moved, and says so', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    seedLogin(ID, 'secret-token')
    writeFileSync(join(dataPath, '.quarantine'), 'in the way')
    const client = await startSession(built)
    await makeReady(built, client)

    client.emit({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await until(() => built.sessions.rows.get(ID)?.lastError != null)

    expect(client.callsOf('discardAuth')).toHaveLength(0)
    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(built.sessions.rows.get(ID)).toMatchObject({
      status: 'created',
      lastError: expect.stringMatching(/could not be moved/) as string
    })
  })

  it('logs every disconnect before it acts: reason, status, time since ready, and no account data', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    const warn = jest.spyOn(Logger.prototype, 'warn')
    const client = await startSession(built)
    await makeReady(built, client)
    await jest.advanceTimersByTimeAsync(1500)

    client.emit({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await flush()

    const lines = warn.mock.calls.map((call: unknown[]) => String(call[0]))
    const line = lines.find(text => text.includes('reason=LOGOUT'))
    expect(line).toMatch(/status=ready/)
    expect(line).toMatch(/sinceReadyMs=1[0-9]{3}\b/)
    expect(lines.join('\n')).not.toContain(PHONE)
    // The flow is the one it always was: forgotten, no retry
    expect(built.manager.status(ID)).toBe('created')
  })

  it.each([
    ['0', 'client_fatal'],
    ['1', 'sync_fail'],
    ['2', 'history_sync_timeout'],
    ['3', 'account_locked'],
    [undefined, 'unspecified'],
    ['77', 'other'],
    ['15551234567', 'other']
  ])('counts a LOGOUT with the code %j under the label %j', async (code, label) => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    const client = await startSession(built)
    await makeReady(built, client)
    client.logoutReason = code

    client.emit({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await flush()

    const metric = await built.metrics.metrics.logouts.get()
    const counted = metric.values.filter(value => value.value > 0)
    expect(counted).toEqual([expect.objectContaining({ labels: { reason: label }, value: 1 })])
  })

  it('does not count a disconnect that is not a logout', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    const client = await startSession(built)
    await makeReady(built, client)

    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()

    expect(
      (await built.metrics.metrics.logouts.get()).values.every(value => value.value === 0)
    ).toBe(true)
  })

  it('counts the calls that failed because WhatsApp Web changed, by kind and target, and stops after the client is gone', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    const client = await startSession(built)
    await makeReady(built, client)

    client.drift({ kind: 'signature', target: 'WAWebX.fn' })
    client.drift({ kind: 'signature', target: 'WAWebX.fn' })
    client.drift({ kind: 'lazy_module', target: 'WAWebY' })

    const drift = async (): Promise<(string | number | undefined)[][]> =>
      (await built.metrics.metrics.waWebDrift.get()).values.map(value => {
        const labels: Partial<Record<string, string | number>> = value.labels
        return [labels['kind'], labels['target'], value.value]
      })
    const values = await drift()
    expect(values).toEqual(
      expect.arrayContaining([
        ['signature', 'WAWebX.fn', 2],
        ['lazy_module', 'WAWebY', 1]
      ])
    )

    await built.manager.beforeApplicationShutdown()
    client.drift({ kind: 'signature', target: 'WAWebX.fn' })
    expect(await drift()).toEqual(values)
  })

  it('measures every call into the library by operation, and counts the failed ones by kind', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    const client = await startSession(built)
    await makeReady(built, client)

    client.called({ operation: 'getChats', seconds: 0.2 })
    client.called({ operation: 'getChats', seconds: 3, failure: 'TIMEOUT' })

    const errors = async (): Promise<(string | number | undefined)[][]> =>
      (await built.metrics.metrics.waCallErrors.get()).values.map(value => {
        const labels: Partial<Record<string, string | number>> = value.labels
        return [labels['op'], labels['type'], value.value]
      })
    expect(await errors()).toEqual([['getChats', 'TIMEOUT', 1]])
    const observed = (await built.metrics.metrics.waCallDurationSeconds.get()).values.find(
      value => value.metricName === 'gw_wa_call_duration_seconds_count'
    )
    expect(observed?.value).toBe(2)

    // The destroy of a client, and a start that was abandoned and fails later, end after the run of
    // the session did: a frozen browser must show
    client.script('destroy', () => {
      client.called({ operation: 'destroy', seconds: 60, failure: 'TIMEOUT' })
    })
    await built.manager.beforeApplicationShutdown()
    client.called({ operation: 'initialize', seconds: 180, failure: 'TIMEOUT' })
    expect(await errors()).toEqual([
      ['getChats', 'TIMEOUT', 1],
      ['destroy', 'TIMEOUT', 1],
      ['initialize', 'TIMEOUT', 1]
    ])
  })

  describe('the WhatsApp Web build of each session', () => {
    const buildOf = async (built: Built): Promise<Record<string, number>> => {
      const metric = await built.metrics.metrics.waWebBuild.get()
      const counts: Record<string, number> = {}
      for (const value of metric.values) counts[String(value.labels['version'])] = value.value
      return counts
    }
    const warnings = (warn: jest.SpyInstance): string =>
      warn.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')

    it('counts the sessions that run a build and clears it when the session leaves ready', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(built)
      client.script('getWWebVersion', () => '2.3000.1054292354')

      await makeReady(built, client)
      expect(await buildOf(built)).toEqual({ '2.3000.1054292354': 1 })

      client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
      await flush()
      expect(await buildOf(built)).toEqual({})
    })

    it('does not keep the build of a session that left ready while the page was asked for it', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(built)
      let answer: (version: string) => void = () => undefined
      client.script(
        'getWWebVersion',
        () =>
          new Promise<string>(resolve => {
            answer = resolve
          })
      )
      const ready = makeReady(built, client)
      await flush()

      client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
      await flush()
      answer('2.3000.7')
      await ready
      await flush()

      expect(await buildOf(built)).toEqual({})
    })

    it('clears the build of a session that is removed', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(built)
      client.script('getWWebVersion', () => '2.3000.5')
      await makeReady(built, client)
      expect(await buildOf(built)).toEqual({ '2.3000.5': 1 })

      await built.manager.remove(ID)

      expect(await buildOf(built)).toEqual({})
    })

    it('labels a build that is not of the known form as unknown', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(built)
      client.script('getWWebVersion', () => 'https://x.test/?q=15551234567')

      await makeReady(built, client)

      expect(await buildOf(built)).toEqual({ unknown: 1 })
    })

    it('survives a page that cannot say its build', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(built)
      client.script('getWWebVersion', () => Promise.reject(new Error('detached')))

      await makeReady(built, client)

      expect(built.manager.status(ID)).toBe('ready')
      expect(await buildOf(built)).toEqual({})
    })

    it('warns when the build differs from the one the gateway saw before', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const warn = jest.spyOn(Logger.prototype, 'warn')
      const first = await startSession(built)
      first.script('getWWebVersion', () => '2.3000.1')
      await makeReady(built, first)
      expect(warnings(warn)).not.toContain('build changed')

      first.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
      await flush()
      await jest.advanceTimersByTimeAsync(600_000)
      const second = built.factory.clients[1]
      if (!second) throw new Error('the session did not reconnect')
      second.script('getWWebVersion', () => '2.3000.2')
      await makeReady(built, second)

      expect(warnings(warn)).toContain('WhatsApp Web build changed from 2.3000.1 to 2.3000.2')
    })

    it('warns when the build is not the verified one, and says nothing when it is or none is set', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn')
      const other = build({ WWEB_VERIFIED_BUILD: '2.3000.9' })
      other.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(other)
      client.script('getWWebVersion', () => '2.3000.1')
      await makeReady(other, client)
      expect(warnings(warn)).toContain('is not the verified build 2.3000.9')

      warn.mockClear()
      const same = build({ WWEB_VERIFIED_BUILD: '2.3000.1' })
      same.sessions.seed({ id: ID, linkedAt: NOW })
      const sameClient = await startSession(same)
      sameClient.script('getWWebVersion', () => '2.3000.1')
      await makeReady(same, sameClient)
      expect(warnings(warn)).not.toContain('verified build')

      warn.mockClear()
      const none = build()
      none.sessions.seed({ id: ID, linkedAt: NOW })
      const noneClient = await startSession(none)
      noneClient.script('getWWebVersion', () => '2.3000.1')
      await makeReady(none, noneClient)
      expect(warnings(warn)).not.toContain('verified build')
    })
  })

  describe('the call hook of each ready session', () => {
    const hookless = async (built: Built): Promise<number> =>
      (await built.metrics.metrics.waCallHookMissing.get()).values[0]?.value ?? 0
    const warnings = (warn: jest.SpyInstance): string =>
      warn.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')
    const startWith = async (
      built: Built,
      hook: () => boolean | Promise<boolean>
    ): Promise<Awaited<ReturnType<typeof startSession>>> => {
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(built)
      client.script('hasCallHook', hook)
      await makeReady(built, client)
      return client
    }

    it('counts nothing and says nothing when the hook is there', async () => {
      const built = build()
      const warn = jest.spyOn(Logger.prototype, 'warn')

      const client = await startWith(built, () => true)

      expect(client.callsOf('hasCallHook')).toHaveLength(1)
      expect(await hookless(built)).toBe(0)
      expect(warnings(warn)).not.toContain('call hook')
    })

    it('counts and warns of a ready session without it, and the session stays ready', async () => {
      const built = build()
      const warn = jest.spyOn(Logger.prototype, 'warn')

      await startWith(built, () => false)

      expect(await hookless(built)).toBe(1)
      expect(warnings(warn)).toContain(`[${ID}] Incoming calls will not be reported`)
      expect(built.manager.status(ID)).toBe('ready')
    })

    it('stops counting a session that leaves ready', async () => {
      const built = build()
      const client = await startWith(built, () => false)

      client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
      await flush()

      expect(await hookless(built)).toBe(0)
    })

    it('stops counting a session that is removed', async () => {
      const built = build()
      await startWith(built, () => false)

      await built.manager.remove(ID)

      expect(await hookless(built)).toBe(0)
    })

    it('forgets it when a later ready of the same client finds the hook', async () => {
      const built = build()
      let installed = false
      const client = await startWith(built, () => installed)
      expect(await hookless(built)).toBe(1)

      installed = true
      await makeReady(built, client)

      expect(await hookless(built)).toBe(0)
    })

    // The disconnect waits its turn behind `ready`, then drops what the check counted
    it('does not leave counted a session that disconnects while the page is asked', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW })
      const client = await startSession(built)
      let answer: (installed: boolean) => void = () => undefined
      client.script(
        'hasCallHook',
        () =>
          new Promise<boolean>(resolve => {
            answer = resolve
          })
      )
      const ready = makeReady(built, client)
      await flush()

      client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
      await flush()
      answer(false)
      await ready
      await flush()

      expect(await hookless(built)).toBe(0)
    })

    it('applies the account settings without waiting for the page to answer', async () => {
      const built = build()
      built.sessions.seed({ id: ID, linkedAt: NOW, settings: { backgroundSync: true } })
      const client = await startSession(built)
      let answer: (installed: boolean) => void = () => undefined
      client.script(
        'hasCallHook',
        () =>
          new Promise<boolean>(resolve => {
            answer = resolve
          })
      )
      const ready = makeReady(built, client)
      await flush()

      expect(client.callsOf('setBackgroundSync')).toHaveLength(1)
      answer(true)
      await ready
    })

    it('drops the earlier verdict when a later ready cannot ask the page', async () => {
      const built = build()
      const client = await startWith(built, () => false)
      expect(await hookless(built)).toBe(1)

      client.script('hasCallHook', () => Promise.reject(new Error('detached')))
      // A `ready` on its own: the session never left ready, so nothing else forgot the verdict
      client.emit({ event: 'ready', data: {} })
      await flush()

      expect(await hookless(built)).toBe(0)
    })

    it('does not call it missing when the page cannot be asked', async () => {
      const built = build()
      const warn = jest.spyOn(Logger.prototype, 'warn')

      await startWith(built, () => Promise.reject(new Error('detached')))

      expect(await hookless(built)).toBe(0)
      expect(warnings(warn)).toContain('Looking for the call hook failed')
      expect(built.manager.status(ID)).toBe('ready')
    })
  })

  it('logs the reason of a disconnect that is not a logout too', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    const warn = jest.spyOn(Logger.prototype, 'warn')
    const client = await startSession(built)
    await makeReady(built, client)

    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()

    expect(warn.mock.calls.map((call: unknown[]) => String(call[0])).join('\n')).toContain(
      'reason=NAVIGATION'
    )
  })

  it('does not count the time since an earlier run became ready', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    const warn = jest.spyOn(Logger.prototype, 'warn')
    const first = await startSession(built)
    await makeReady(built, first)
    first.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()
    await untilNextClient(built, 1)
    const second = built.factory.clients[1]
    warn.mockClear()

    second?.emit({ event: 'disconnected', data: { reason: 'CONFLICT' } })
    await flush()

    const line = warn.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .find(text => text.includes('reason=CONFLICT'))
    expect(line).toContain('sinceReadyMs=none')
  })

  it('deletes the saved login on a logout asked through the API', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    const client = await startSession(built)
    await makeReady(built, client)

    await built.manager.logout(ID)

    expect(client.callsOf('discardAuth')).toHaveLength(1)
  })

  it('still ends in created when the saved login cannot be deleted', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const client = await startSession(built)
    await makeReady(built, client)
    client.script('discardAuth', () => Promise.reject(new WaOperationError('discardAuth')))

    await built.manager.logout(ID)

    expect(built.manager.status(ID)).toBe('created')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Deleting the saved login failed'))
  })

  it('does not delete the login when the session only stops or drops', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    const client = await startSession(built)
    await makeReady(built, client)
    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()
    await built.manager.stop(ID)

    expect(client.callsOf('discardAuth')).toHaveLength(0)
  })

  it('gives up as failed after SESSION_INITIALIZE_MAX_ATTEMPTS browser starts in a row', async () => {
    const built = build({ SESSION_INITIALIZE_MAX_ATTEMPTS: '3' }, { initializeFails: true })
    built.sessions.seed({ id: ID })
    await built.manager.start(ID)
    await flush()
    expect(built.manager.status(ID)).toBe('disconnected')
    await untilNextClient(built, 1)
    await flush()
    expect(built.manager.status(ID)).toBe('disconnected')
    await untilNextClient(built, 2)
    await flush()

    expect(built.manager.status(ID)).toBe('failed')
    expect(built.sessions.rows.get(ID)?.lastError).toMatch(/did not start 3 times in a row/)
    expect(built.sessions.rows.get(ID)?.lastError).toMatch(/initialize failed \(WaOperationError\)/)
    const clients = built.factory.clients.length
    await jest.advanceTimersByTimeAsync(900_000)
    expect(built.factory.clients).toHaveLength(clients)
    expect(clients).toBe(3)
  })

  it('counts the failed starts again after a sign of life such as a QR code', async () => {
    let calls = 0
    const built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: () =>
          calls++ === 2 ? Promise.resolve() : Promise.reject(new WaOperationError('x'))
      }
    )
    built.sessions.seed({ id: ID })
    await built.manager.start(ID)
    await flush()
    await untilNextClient(built, 1)
    await flush()
    await untilNextClient(built, 2)
    built.factory.clientFor(ID)?.emit({ event: 'qr', data: { qr: 'q' } })
    await flush()
    expect(built.manager.status(ID)).toBe('qr')
    built.factory.clientFor(ID)?.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()
    await untilNextClient(built, 3)
    await flush()

    // The fourth start fails too, but it is the first of a new run of failures
    expect(built.manager.status(ID)).toBe('disconnected')
  })

  it('puts what to do into lastError when a foreign process holds the profile', async () => {
    const built = build(
      {},
      {
        initialize: () =>
          Promise.reject(new WaProfileLockedError(4242, 'it does not belong to this gateway'))
      }
    )
    built.sessions.seed({ id: ID })
    await built.manager.start(ID)
    await flush()

    expect(built.sessions.rows.get(ID)?.lastError).toMatch(
      /WaProfileLockedError\): the browser profile is locked by process 4242/
    )
  })

  it('fails on a CONFLICT unless the takeover is on', async () => {
    const off = build()
    off.sessions.seed({ id: ID })
    const client = await startSession(off)
    client.emit({ event: 'change_state', data: { state: 'CONFLICT' } })
    await flush()
    expect(off.manager.status(ID)).toBe('failed')
    expect(off.sessions.rows.get(ID)?.lastError).toMatch(/CONFLICT/)

    const on = build({ TAKEOVER_ON_CONFLICT: 'true' })
    on.sessions.seed({ id: ID })
    const takeover = await startSession(on)
    takeover.emit({ event: 'change_state', data: { state: 'CONFLICT' } })
    await flush()
    expect(on.manager.status(ID)).toBe('starting')
  })

  it('ignores the events nobody reacts to', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    client.emit({ event: 'loading_screen', data: { percent: '50', message: 'x' } })
    client.emit({ event: 'change_state', data: { state: 'CONNECTED' } })
    await flush()
    expect(statusesOf(built)).toEqual(['starting'])
  })

  it('keeps going when the status cannot be saved or published', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    built.sessions.update.mockRejectedValueOnce(new Error('db down'))
    built.pipeline.publish.mockRejectedValueOnce(new Error('redis down'))
    client.emit({ event: 'qr', data: { qr: 'x' } })
    await flush()
    expect(built.manager.status(ID)).toBe('qr')
  })

  it('counts the sessions of each status in the gauge', async () => {
    const built = build()
    built.sessions.seed({ id: 'a' })
    built.sessions.seed({ id: 'b' })
    built.manager.onApplicationBootstrap()
    await flush()
    expect(await built.gauge('created')).toBe(2)

    const client = await startSession(built, 'a')
    await makeReady(built, client)
    expect(await built.gauge('created')).toBe(1)
    expect(await built.gauge('ready')).toBe(1)
  })
})

describe('SessionManager reconnect', () => {
  beforeEach(() => {
    jest.spyOn(Math, 'random').mockReturnValue(0)
  })

  async function ready(built: Built): Promise<FakeWhatsAppClient> {
    const client = await startSession(built)
    await makeReady(built, client)
    return client
  }

  it('destroys the client, waits and starts a new one', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    built.trail.length = 0

    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()

    expect(built.manager.status(ID)).toBe('disconnected')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('disconnected (NAVIGATION)')
    expect(built.published.at(-1)?.data).toEqual({
      status: 'disconnected',
      previous: 'ready',
      reason: 'disconnected (NAVIGATION)'
    })
    // The pipeline is closed while the client is still there, then the client goes
    expect(built.trail).toEqual([`close:${ID}`])
    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(client.listenerCount).toBe(0)
    expect(() => built.manager.requireReady(ID)).toThrow(ConflictError)

    await jest.advanceTimersByTimeAsync(2499)
    expect(built.factory.clients).toHaveLength(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(built.factory.clients).toHaveLength(2)
    expect(built.trail).toEqual([`close:${ID}`, `create:${ID}`, `open:${ID}`, `initialize:${ID}`])
    expect(built.manager.status(ID)).toBe('starting')
  })

  it('doubles the wait of every attempt up to five minutes, with jitter', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    await ready(built)
    const waits: number[] = []

    for (let attempt = 1; attempt <= 9; attempt++) {
      const before = built.factory.clients.length
      const client = built.factory.clientFor(ID)
      client?.emit({ event: 'session_error', data: { code: 'CRASH', message: 'x' } })
      await flush()
      const waited = await untilNextClient(built, before)
      waits.push(waited)
    }
    // random = 0: half of the ceiling 5 s, 10 s, 20 s ... capped at 300 s
    expect(waits).toEqual([2500, 5000, 10_000, 20_000, 40_000, 80_000, 150_000, 150_000, 150_000])

    jest.spyOn(Math, 'random').mockReturnValue(0.5)
    const before = built.factory.clients.length
    built.factory.clientFor(ID)?.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()
    await jest.advanceTimersByTimeAsync(224_999)
    expect(built.factory.clients).toHaveLength(before)
    await jest.advanceTimersByTimeAsync(1)
    expect(built.factory.clients).toHaveLength(before + 1)
  })

  it('counts a browser that went away apart from the restarts of the watchdog', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    client.emit({ event: 'session_error', data: { code: 'BROWSER_DISCONNECTED', message: 'x' } })
    await flush()

    const recoveries = await built.metrics.metrics.browserRecoveries.get()
    expect(recoveries.values.filter(value => value.value > 0)).toEqual([
      expect.objectContaining({ labels: { code: 'BROWSER_DISCONNECTED' }, value: 1 })
    ])
    expect((await built.metrics.metrics.watchdogRestarts.get()).values[0]?.value).toBe(0)
  })

  it('reconnects after a session_error', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    client.emit({ event: 'session_error', data: { code: 'BROWSER_CLOSED', message: 'x' } })
    await flush()

    expect(built.manager.status(ID)).toBe('disconnected')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('session error (BROWSER_CLOSED)')
    await jest.advanceTimersByTimeAsync(2500)
    expect(built.factory.clients).toHaveLength(2)
  })

  it('treats a browser that does not start as a drop', async () => {
    const built = build({}, { initializeFails: true })
    built.sessions.seed({ id: ID })
    await built.manager.start(ID)
    await flush()

    expect(built.manager.status(ID)).toBe('disconnected')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('initialize failed (WaOperationError)')
    await jest.advanceTimersByTimeAsync(2500)
    expect(built.factory.clients).toHaveLength(2)
  })

  it('treats a pipeline that cannot open as a drop', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.pipeline.open.mockRejectedValueOnce(new Error('no pipeline'))
    await built.manager.start(ID)
    await flush()
    expect(built.manager.status(ID)).toBe('disconnected')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('start failed (Error)')
  })

  it('gives up as failed once SESSION_RECONNECT_MAX_ATTEMPTS are spent', async () => {
    const built = build({ SESSION_RECONNECT_MAX_ATTEMPTS: '2' })
    built.sessions.seed({ id: ID })
    await startSession(built)

    for (let attempt = 1; attempt <= 2; attempt++) {
      built.factory
        .clientFor(ID)
        ?.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
      await flush()
      expect(built.manager.status(ID)).toBe('disconnected')
      await jest.advanceTimersByTimeAsync(300_000)
    }
    built.factory.clientFor(ID)?.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()

    expect(built.manager.status(ID)).toBe('failed')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('reconnect attempts exhausted')
    const clients = built.factory.clients.length
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.factory.clients).toHaveLength(clients)
    expect(clients).toBe(3)
  })

  it('starts counting again after a ready', async () => {
    const built = build({ SESSION_RECONNECT_MAX_ATTEMPTS: '1' })
    built.sessions.seed({ id: ID })
    await startSession(built)

    // With one attempt allowed, a counter that was not reset would fail the second drop
    for (let round = 1; round <= 3; round++) {
      const client = built.factory.clientFor(ID)
      client?.emit({ event: 'ready', data: {} })
      await flush()
      expect(built.manager.status(ID)).toBe('ready')
      client?.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
      await flush()
      expect(built.manager.status(ID)).toBe('disconnected')
      await jest.advanceTimersByTimeAsync(300_000)
    }
  })

  it('stops waiting when the session is stopped in between', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()

    await built.manager.stop(ID)
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.factory.clients).toHaveLength(1)
    expect(built.manager.status(ID)).toBe('stopped')
  })

  it('survives a client that will not be destroyed', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    client.script('destroy', () => new Promise<void>(() => undefined))
    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await jest.advanceTimersByTimeAsync(15_000)
    expect(built.manager.status(ID)).toBe('disconnected')
  })
})

describe('SessionManager commands', () => {
  it('stops a session for good', async () => {
    const built = build()
    built.sessions.seed({ id: ID, autoStart: true })
    const client = await startSession(built)
    await makeReady(built, client)

    await expect(built.manager.stop(ID)).resolves.toMatchObject({
      status: 'stopped',
      autoStart: false
    })
    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(client.callsOf('logout')).toHaveLength(0)
    expect(built.published.at(-1)?.data).toEqual({ status: 'stopped', previous: 'ready' })
    expect(() => built.manager.requireReady(ID)).toThrow(ConflictError)
  })

  it('restarts with a new client and keeps autoStart', async () => {
    const built = build()
    built.sessions.seed({ id: ID, autoStart: true })
    const client = await startSession(built)
    await makeReady(built, client)

    await expect(built.manager.restart(ID)).resolves.toMatchObject({
      status: 'starting',
      autoStart: true
    })
    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(built.factory.clients).toHaveLength(2)
    expect(statusesOf(built).slice(-2)).toEqual(['stopped', 'starting'])
  })

  it('logs out, forgets the account and does not come back at boot', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    const client = await startSession(built)
    await makeReady(built, client)

    await expect(built.manager.logout(ID)).resolves.toMatchObject({
      status: 'created',
      autoStart: false,
      phoneNumber: null,
      linkedAt: null
    })
    expect(client.callsOf('logout')).toHaveLength(1)
    expect(client.callsOf('destroy')).toHaveLength(1)
  })

  it('logs out a session that has no client and no saved login without failing', async () => {
    const built = build()
    built.sessions.seed({ id: ID })

    await expect(built.manager.logout(ID)).resolves.toMatchObject({ status: 'created' })
  })

  it('removes the session, its row and its Redis keys', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)

    await built.manager.remove(ID)

    expect(client.callsOf('logout')).toHaveLength(1)
    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(built.sessions.rows.has(ID)).toBe(false)
    expect(() => built.manager.status(ID)).toThrow(NotFoundError)
    expect(built.redis.scan).toHaveBeenCalledWith('0', 'MATCH', `dedupe:${ID}:*`, 'COUNT', 200)
    expect(built.redis.del).toHaveBeenCalledWith(
      `seq:${ID}`,
      `events:${ID}`,
      `dedupe:${ID}:message:a`
    )
  })

  it('removes a session whose logout fails', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    client.script('logout', () => Promise.reject(new WaOperationError('gone')))
    await built.manager.remove(ID)
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.sessions.rows.has(ID)).toBe(false)
    expect(built.factory.clients).toHaveLength(1)
  })

  it('removes a session that never ran, and survives a Redis that fails', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.redis.scan.mockRejectedValueOnce(new Error('redis down'))
    await expect(built.manager.remove(ID)).resolves.toBeUndefined()
    expect(built.sessions.rows.has(ID)).toBe(false)
    await expect(built.manager.remove(ID)).rejects.toBeInstanceOf(NotFoundError)
  })

  it('deletes the parked events of the session, which carry message content', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.redis.scan.mockImplementation((_cursor: string, _match: string, pattern: string) =>
      Promise.resolve(['0', pattern === `parked:${ID}:*` ? [`parked:${ID}:a`] : []])
    )

    await built.manager.remove(ID)

    expect(built.redis.del).toHaveBeenCalledWith(`seq:${ID}`, `events:${ID}`, `parked:${ID}:a`)
  })

  it('scans every page of the dedupe keys', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.redis.scan
      .mockResolvedValueOnce(['7', ['dedupe:support-line:a']])
      .mockResolvedValueOnce(['0', ['dedupe:support-line:b']])
    await built.manager.remove(ID)
    // Two pages of dedupe keys and one of parked events
    expect(built.redis.scan).toHaveBeenCalledTimes(3)
    expect(built.redis.del).toHaveBeenCalledWith(
      `seq:${ID}`,
      `events:${ID}`,
      'dedupe:support-line:a',
      'dedupe:support-line:b'
    )
  })

  it('hands out the client only while the session is ready', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.manager.onApplicationBootstrap()
    await flush()
    expect(() => built.manager.requireReady(ID)).toThrow(ConflictError)

    const client = await startSession(built)
    await makeReady(built, client)
    expect(built.manager.requireReady(ID)).toBe(client)

    await built.manager.resetState(ID)
    expect(client.callsOf('resetState')).toHaveLength(1)
    expect(() => built.manager.requireReady('ghost')).toThrow(NotFoundError)
  })

  it('hands out the client of a session that waits for a login, only in the statuses asked', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    expect(() => built.manager.requireLinking(ID, 'qr', 'pairing_code')).toThrow(ConflictError)

    client.emit({ event: 'qr', data: { qr: 'qr-text' } })
    await flush()
    expect(built.manager.requireLinking(ID, 'qr', 'pairing_code')).toBe(client)
    expect(() => built.manager.requireLinking(ID, 'pairing_code')).toThrow(ConflictError)

    client.emit({ event: 'code', data: { code: 'ABCD-1234' } })
    await flush()
    expect(built.manager.requireLinking(ID, 'pairing_code')).toBe(client)

    await makeReady(built, client)
    expect(() => built.manager.requireLinking(ID, 'qr', 'pairing_code')).toThrow(ConflictError)
    expect(() => built.manager.requireLinking('ghost', 'qr')).toThrow(NotFoundError)
  })

  it('runs the commands of one session one after the other', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    await Promise.all([built.manager.start(ID), built.manager.stop(ID), built.manager.start(ID)])
    expect(built.manager.status(ID)).toBe('starting')
    expect(built.factory.clients).toHaveLength(2)
    expect(built.factory.clients[0]?.callsOf('destroy')).toHaveLength(1)
  })
})

describe('SessionManager boot and shutdown', () => {
  const linked = { linkedAt: NOW, autoStart: true }

  it('starts the linked sessions one after another, SESSION_START_STAGGER_MS apart', async () => {
    const built = build({ SESSION_START_STAGGER_MS: '5000' })
    built.sessions.seed({ id: 'a', ...linked })
    built.sessions.seed({ id: 'b', ...linked })
    built.sessions.seed({ id: 'c', ...linked })

    built.manager.onApplicationBootstrap()
    await flush()
    expect(built.factory.clients.map(client => client.sessionId)).toEqual(['a'])
    await jest.advanceTimersByTimeAsync(4999)
    expect(built.factory.clients).toHaveLength(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(built.factory.clients.map(client => client.sessionId)).toEqual(['a', 'b'])
    await jest.advanceTimersByTimeAsync(5000)
    expect(built.factory.clients.map(client => client.sessionId)).toEqual(['a', 'b', 'c'])
  })

  it('does not block the application while it waits', () => {
    const built = build()
    built.sessions.seed({ id: 'a', ...linked })
    expect(built.manager.onApplicationBootstrap()).toBeUndefined()
  })

  it('skips the sessions that are not linked or not meant to run', async () => {
    const built = build({ SESSION_START_STAGGER_MS: '1' })
    built.sessions.seed({ id: 'never-linked', autoStart: true })
    built.sessions.seed({ id: 'stopped-by-hand', linkedAt: NOW, autoStart: false })
    built.sessions.seed({ id: 'ok', ...linked })

    built.manager.onApplicationBootstrap()
    await jest.advanceTimersByTimeAsync(100)
    expect(built.factory.clients.map(client => client.sessionId)).toEqual(['ok'])
  })

  it('settles the status a crash left behind in rows that will not start', async () => {
    const built = build()
    built.sessions.seed({ id: 'stale', status: 'ready', autoStart: false })
    built.sessions.seed({ id: 'fresh', status: 'created' })
    built.sessions.seed({ id: 'broken', status: 'failed' })

    built.manager.onApplicationBootstrap()
    await flush()

    expect(built.sessions.rows.get('stale')?.status).toBe('stopped')
    expect(built.sessions.rows.get('fresh')?.status).toBe('created')
    expect(built.sessions.rows.get('broken')?.status).toBe('failed')
    expect(built.published).toEqual([
      {
        sessionId: 'stale',
        event: 'session_status',
        data: { status: 'stopped', previous: 'ready', reason: 'gateway restarted' }
      }
    ])
  })

  it('goes on with the next session when one cannot start, and respects MAX_SESSIONS', async () => {
    const built = build({ SESSION_START_STAGGER_MS: '1', MAX_SESSIONS: '1' })
    built.sessions.seed({ id: 'a', ...linked })
    built.sessions.seed({ id: 'b', ...linked })

    built.manager.onApplicationBootstrap()
    await jest.advanceTimersByTimeAsync(100)
    expect(built.factory.clients.map(client => client.sessionId)).toEqual(['a'])
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('[b] Restoring'))
  })

  it('logs a boot that cannot read the database instead of crashing', async () => {
    const built = build()
    built.sessions.list.mockRejectedValueOnce(new Error('db down'))
    built.manager.onApplicationBootstrap()
    await flush()
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('Restoring the sessions failed'))
  })

  it('settles whenLoaded with the statuses read, before any session has started', async () => {
    const built = build({ SESSION_START_STAGGER_MS: '5000' })
    built.sessions.seed({ id: 'a', ...linked })
    expect(() => built.manager.status('a')).toThrow(/does not exist/)

    let startedWhenLoaded = -1
    const waiting = built.manager.whenLoaded().then(() => {
      startedWhenLoaded = built.factory.clients.length
      return built.manager.status('a')
    })
    built.manager.onApplicationBootstrap()
    await flush()

    await expect(waiting).resolves.toBeDefined()
    // The workers may run now, and the session is still to be started: that is a not-ready wait
    expect(startedWhenLoaded).toBe(0)
    expect(built.sessions.list).toHaveBeenCalledTimes(1)
  })

  it('rejects whenLoaded when the rows cannot be read and reads again on the next call', async () => {
    const built = build()
    built.sessions.seed({ id: 'a', ...linked })
    built.sessions.list.mockRejectedValueOnce(new Error('db down'))

    await expect(built.manager.whenLoaded()).rejects.toThrow('db down')
    await expect(built.manager.whenLoaded()).resolves.toBeUndefined()
    expect(built.manager.status('a')).toBeDefined()
  })

  it('does not let a browser that will not close hold up the end of the shutdown', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    client.script('destroy', () => new Promise<void>(() => undefined))
    let ended = false

    const shutdown = built.manager.beforeApplicationShutdown().then(() => (ended = true))
    await jest.advanceTimersByTimeAsync(SHUTDOWN_SESSIONS_MS)

    expect(ended).toBe(true)
    expect(built.pipeline.closeAll).toHaveBeenCalled()
    await shutdown
  })

  it('saves the bounds when a row that is behind waits for a teardown that hangs', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    // The write of the ready row fails and waits for its retry
    built.sessions.update.mockRejectedValueOnce(new Error('db down'))
    await makeReady(built, client)
    client.script('destroy', () => new Promise<void>(() => undefined))
    let ended = false

    const shutdown = built.manager.beforeApplicationShutdown().then(() => (ended = true))
    await jest.advanceTimersByTimeAsync(SHUTDOWN_SESSIONS_MS + SHUTDOWN_SAVE_MS)

    expect(ended).toBe(true)
    expect(built.pipeline.closeAll).toHaveBeenCalled()
    await shutdown
  })

  it('destroys every client at shutdown without logging out and stops the restore', async () => {
    const built = build({ SESSION_START_STAGGER_MS: '5000' })
    built.sessions.seed({ id: 'a', ...linked })
    built.sessions.seed({ id: 'b', ...linked })
    built.manager.onApplicationBootstrap()
    await flush()
    const client = built.factory.clientFor('a')
    const published = built.published.length

    await built.manager.beforeApplicationShutdown()
    await jest.advanceTimersByTimeAsync(60_000)

    expect(client?.callsOf('destroy')).toHaveLength(1)
    expect(client?.callsOf('logout')).toHaveLength(0)
    expect(built.factory.clients).toHaveLength(1)
    expect(built.published).toHaveLength(published)
    expect(built.sessions.rows.get('a')?.status).toBe('starting')
  })

  it('does not reconnect after shutdown', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()

    await built.manager.beforeApplicationShutdown()
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.factory.clients).toHaveLength(1)
  })
})

describe('SessionManager races and edge cases', () => {
  beforeEach(() => {
    jest.spyOn(Math, 'random').mockReturnValue(0)
  })

  async function ready(built: Built): Promise<FakeWhatsAppClient> {
    const client = await startSession(built)
    await makeReady(built, client)
    return client
  }

  it('drops an event that was queued behind the drop that replaced its client', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const old = await ready(built)

    // Both reach the queue while the client is still listening; the second one finds a newer world
    old.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    old.emit({ event: 'auth_failure', data: { message: 'late' } })
    await flush()

    expect(built.manager.status(ID)).toBe('disconnected')
    await jest.advanceTimersByTimeAsync(2500)
    expect(built.factory.clients).toHaveLength(2)
    expect(built.manager.status(ID)).toBe('starting')
  })

  it('ignores a browser that failed to start after a newer client took its place', async () => {
    const rejects: ((error: Error) => void)[] = []
    const built = build(
      {},
      { initialize: () => new Promise<void>((_resolve, reject) => rejects.push(reject)) }
    )
    built.sessions.seed({ id: ID })
    const old = await startSession(built)
    old.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()
    await jest.advanceTimersByTimeAsync(2500)
    expect(built.factory.clients).toHaveLength(2)

    rejects[0]?.(new WaOperationError('too late'))
    await flush()

    expect(built.manager.status(ID)).toBe('starting')
    expect(built.factory.clients).toHaveLength(2)
    expect(built.factory.clients[1]?.callsOf('destroy')).toHaveLength(0)
  })

  it('removes a session that is waiting to reconnect and never relaunches it', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()
    expect(built.manager.status(ID)).toBe('disconnected')

    await built.manager.remove(ID)
    await jest.advanceTimersByTimeAsync(600_000)

    expect(built.sessions.rows.has(ID)).toBe(false)
    expect(built.factory.clients).toHaveLength(1)
    expect(built.pipeline.forget).toHaveBeenCalledWith(ID)
  })

  it('keeps the queue of a session usable after a command fails', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.sessions.update.mockRejectedValueOnce(new Error('db'))
    const results = await Promise.allSettled([built.manager.stop('ghost'), built.manager.start(ID)])
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(built.manager.status(ID)).toBe('starting')
  })

  it('makes a command wait for the event handler that is in flight', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    const release = holdNextUpdate(built.sessions)

    client.emit({ event: 'qr', data: { qr: 'x' } })
    const stopping = built.manager.stop(ID)
    await flush()
    expect(client.callsOf('destroy')).toHaveLength(0)

    release()
    await stopping
    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(statusesOf(built)).toEqual(['starting', 'qr', 'stopped'])
  })

  it('frees the slot of a session that failed', async () => {
    const built = build({ MAX_SESSIONS: '1' })
    built.sessions.seed({ id: 'a' })
    built.sessions.seed({ id: 'b' })
    const client = await startSession(built, 'a')
    await expect(built.manager.start('b')).rejects.toMatchObject({ code: 'MAX_SESSIONS_REACHED' })

    client.emit({ event: 'auth_failure', data: { message: 'x' } })
    await flush()
    await expect(built.manager.start('b')).resolves.toMatchObject({ id: 'b' })
  })

  it('refuses a restart that would pass MAX_SESSIONS', async () => {
    const built = build({ MAX_SESSIONS: '1' })
    built.sessions.seed({ id: 'a' })
    built.sessions.seed({ id: 'b', status: 'stopped' })
    await built.manager.start('a')
    await expect(built.manager.restart('b')).rejects.toMatchObject({ code: 'MAX_SESSIONS_REACHED' })
    expect(built.factory.clients).toHaveLength(1)
  })

  it('restarts a session that is not running without announcing a stop', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'failed' })
    await built.manager.restart(ID)
    expect(statusesOf(built)).toEqual(['starting'])
    expect(built.published[0]?.data.previous).toBe('failed')
  })

  it('restarts a session that waits to reconnect and drops the wait', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    client.emit({ event: 'disconnected', data: { reason: 'NAVIGATION' } })
    await flush()

    await built.manager.restart(ID)
    expect(built.factory.clients).toHaveLength(2)
    await jest.advanceTimersByTimeAsync(600_000)
    expect(built.factory.clients).toHaveLength(2)
  })

  it('keeps the phone number of a pairing login across a reconnect', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    await built.manager.start(ID, { pairingPhoneNumber: '5215512345678' })
    built.factory.clientFor(ID)?.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()
    await jest.advanceTimersByTimeAsync(2500)
    expect(built.factory.clients[1]?.options).toEqual({
      pairWithPhoneNumber: { phoneNumber: '5215512345678' }
    })
  })

  it('treats a factory that throws as a drop', async () => {
    const built = build({}, { factoryThrows: true })
    built.sessions.seed({ id: ID })
    await built.manager.start(ID)
    expect(built.manager.status(ID)).toBe('disconnected')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('start failed (Error)')
  })

  it('waits between half and all of the ceiling, never more', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.999999)
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    client.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()
    await jest.advanceTimersByTimeAsync(4998)
    expect(built.factory.clients).toHaveLength(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(built.factory.clients).toHaveLength(2)
  })

  it('turns autoStart back on when a session is started on purpose', async () => {
    const built = build()
    built.sessions.seed({ id: ID, autoStart: false })
    await expect(built.manager.start(ID)).resolves.toMatchObject({ autoStart: true })
    expect(built.sessions.rows.get(ID)?.autoStart).toBe(true)
  })

  it('does not wait for a database that never answers the status write', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.sessions.update.mockImplementation(() => new Promise(() => undefined))
    const starting = built.manager.start(ID)
    await jest.advanceTimersByTimeAsync(5000)
    await starting
    expect(built.manager.status(ID)).toBe('starting')
  })

  it('leaves a session as it is when the delete fails, with a status that is true', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await ready(built)
    built.sessions.delete.mockRejectedValueOnce(new Error('db'))

    await expect(built.manager.remove(ID)).rejects.toThrow('db')

    expect(built.manager.status(ID)).toBe('stopped')
    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(built.sessions.rows.has(ID)).toBe(true)
  })

  it('does not stop a session that was started while the boot was reading the database', async () => {
    const built = build()
    const row = built.sessions.seed({ id: ID, status: 'ready', autoStart: false })
    let answer: (rows: Session[]) => void = () => undefined
    built.sessions.list.mockImplementationOnce(
      () => new Promise<Session[]>(resolve => (answer = resolve))
    )
    built.manager.onApplicationBootstrap()
    await built.manager.start(ID)

    answer([{ ...row }])
    await flush()

    expect(built.manager.status(ID)).toBe('starting')
    expect(statusesOf(built)).toEqual(['starting'])
  })

  it('does not leave a browser behind when the shutdown comes while a start is in flight', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    let open: () => void = () => undefined
    built.pipeline.open.mockImplementationOnce(() => new Promise<void>(resolve => (open = resolve)))
    const starting = built.manager.start(ID)
    await flush()
    const shutdown = built.manager.beforeApplicationShutdown()

    open()
    await Promise.all([starting, shutdown])
    await jest.advanceTimersByTimeAsync(600_000)

    const client = built.factory.clientFor(ID)
    expect(client?.callsOf('destroy')).toHaveLength(1)
    expect(client?.callsOf('initialize')).toHaveLength(0)
    expect(built.factory.clients).toHaveLength(1)
  })

  it('closes the pipelines only after every client is down', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    await startSession(built)
    built.trail.length = 0

    await built.manager.beforeApplicationShutdown()

    expect(built.trail).toEqual([`close:${ID}`, 'closeAll'])
    expect(built.factory.clientFor(ID)?.callsOf('destroy')).toHaveLength(1)
  })

  it('does not start or restart anything once it is shutting down', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    await built.manager.beforeApplicationShutdown()
    await built.manager.start(ID)
    await built.manager.restart(ID)
    expect(built.factory.clients).toHaveLength(0)
  })

  it('does not start a stagger once it is shutting down', async () => {
    const built = build({ SESSION_START_STAGGER_MS: '60000' })
    built.sessions.seed({ id: 'a', linkedAt: NOW })
    built.sessions.seed({ id: 'b', linkedAt: NOW })
    let open: () => void = () => undefined
    built.pipeline.open.mockImplementationOnce(() => new Promise<void>(resolve => (open = resolve)))
    const timers = jest.spyOn(global, 'setTimeout')
    built.manager.onApplicationBootstrap()
    await flush()

    // The restore is inside the start of the first session when the shutdown comes
    const shutdown = built.manager.beforeApplicationShutdown()
    open()
    await shutdown
    await flush()

    expect(timers).not.toHaveBeenCalledWith(expect.any(Function), 60_000)
    expect(built.factory.clients).toHaveLength(1)
  })
})

describe('SessionManager watchdog entry points', () => {
  it('lists the sessions that have a client, with the time of the phase they are in', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    built.sessions.seed({ id: 'idle' })
    const client = await startSession(built)
    await flush()

    expect(built.manager.running()).toEqual([
      { id: ID, status: 'starting', generation: 1, client, phaseStartedAt: NOW.getTime() }
    ])

    await jest.advanceTimersByTimeAsync(60_000)
    client.emit({ event: 'authenticated', data: {} })
    await flush()
    expect(built.manager.running()[0]).toMatchObject({
      status: 'authenticating',
      phaseStartedAt: NOW.getTime() + 60_000
    })

    client.emit({ event: 'ready', data: {} })
    await flush()
    expect(built.manager.running()[0]).toMatchObject({ status: 'ready', phaseStartedAt: undefined })
  })

  it('reconnects the run it was asked about and ignores one that has ended', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')

    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'health check failed 3 times')
    expect(built.manager.status(ID)).toBe('disconnected')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('health check failed 3 times')
    expect(client.callsOf('destroy')).toHaveLength(1)

    // The same request again names a run that is gone
    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'late')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('health check failed 3 times')
  })

  it('fails the run for good, with no reconnect behind it', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')

    await built.manager.failRun(run, 'WATCHDOG_BLOCKED_STATE', 'WhatsApp Web state TOS_BLOCK')
    expect(built.manager.status(ID)).toBe('failed')
    expect(built.sessions.rows.get(ID)?.lastError).toBe('WhatsApp Web state TOS_BLOCK')
    expect(built.manager.running()).toEqual([])

    await jest.advanceTimersByTimeAsync(400_000)
    expect(built.factory.clients).toHaveLength(1)
  })
})

describe('SessionManager watchdog requests about a run that moved on', () => {
  async function startedRun(built: Built): Promise<{
    client: FakeWhatsAppClient
    run: NonNullable<ReturnType<SessionManager['running']>[number]>
  }> {
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await flush()
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')
    return { client, run }
  }

  it('ignores a request about a startup that went on to authenticate in the meantime', async () => {
    const built = build()
    const { client, run } = await startedRun(built)
    await jest.advanceTimersByTimeAsync(200_000)
    client.emit({ event: 'authenticated', data: {} })
    await flush()

    await built.manager.reconnectRun(run, 'WATCHDOG_START_TIMEOUT', 'stuck in starting')
    expect(built.manager.status(ID)).toBe('authenticating')
    expect(client.callsOf('destroy')).toHaveLength(0)
  })

  it('ignores a request about a ready session that is no longer the one it saw', async () => {
    const built = build()
    const { client } = await startedRun(built)
    await makeReady(built, client)
    const [ready] = built.manager.running()
    if (!ready) throw new Error('no run')

    await built.manager.restart(ID)
    await flush()
    const second = built.factory.clientFor(ID)
    expect(second).not.toBe(client)

    await built.manager.failRun(ready, 'WATCHDOG_BLOCKED_STATE', 'WhatsApp Web state TOS_BLOCK')
    await built.manager.reconnectRun(ready, 'WATCHDOG_HEALTH_CHECK', 'late')
    expect(built.manager.status(ID)).toBe('starting')
    expect(built.manager.running()).toHaveLength(1)
  })

  it('ignores both requests once the gateway shuts down', async () => {
    const built = build()
    const { client } = await startedRun(built)
    await makeReady(built, client)
    const [ready] = built.manager.running()
    if (!ready) throw new Error('no run')
    built.pipeline.publish.mockClear()
    // Queued before the shutdown, they would run after the flag is set
    const reconnect = built.manager.reconnectRun(ready, 'WATCHDOG_HEALTH_CHECK', 'late')
    const fail = built.manager.failRun(ready, 'WATCHDOG_BLOCKED_STATE', 'late')
    const shutdown = built.manager.beforeApplicationShutdown()
    await Promise.all([reconnect, fail, shutdown])
    expect(built.pipeline.publish).not.toHaveBeenCalled()
    expect(await built.metrics.metrics.watchdogRestarts.get()).toMatchObject({
      values: [{ value: 0 }]
    })
    expect(built.sessions.rows.get(ID)?.status).toBe('ready')
  })

  it.each([
    ['generation', (run: RunRef): RunRef => ({ ...run, generation: run.generation + 1 })],
    ['status', (run: RunRef): RunRef => ({ ...run, status: 'qr' })],
    [
      'phase start',
      (run: RunRef): RunRef => ({ ...run, phaseStartedAt: (run.phaseStartedAt ?? 0) + 1 })
    ]
  ])('ignores a request whose %s is not the one of the live run', async (_term, change) => {
    const built = build()
    const { run } = await startedRun(built)
    built.pipeline.publish.mockClear()

    await built.manager.reconnectRun(change(run), 'WATCHDOG_START_TIMEOUT', 'late')
    await built.manager.failRun(change(run), 'WATCHDOG_BLOCKED_STATE', 'late')
    expect(built.manager.status(ID)).toBe('starting')
    expect(built.pipeline.publish).not.toHaveBeenCalled()
  })

  it('ignores a request about a ready session that went to qr within the same run', async () => {
    const built = build()
    const { client } = await startedRun(built)
    await makeReady(built, client)
    const [ready] = built.manager.running()
    if (!ready) throw new Error('no run')
    client.emit({ event: 'qr', data: { qr: 'qr-data' } })
    await flush()

    await built.manager.failRun(ready, 'WATCHDOG_BLOCKED_STATE', 'late')
    expect(built.manager.status(ID)).toBe('qr')
  })

  it('counts a reconnect it makes as a restart of the watchdog, and nothing else', async () => {
    const built = build()
    const { client } = await startedRun(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')
    const restarts = async (): Promise<number | undefined> =>
      (await built.metrics.metrics.watchdogRestarts.get()).values[0]?.value

    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'health check failed 3 times')
    expect(await restarts()).toBe(1)
    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'late')
    expect(await restarts()).toBe(1)

    // A failure that needs a person is not a restart
    const other = build()
    const second = await startedRun(other)
    await makeReady(other, second.client)
    const [ready] = other.manager.running()
    if (!ready) throw new Error('no run')
    await other.manager.failRun(ready, 'WATCHDOG_BLOCKED_STATE', 'WhatsApp Web state TOS_BLOCK')
    expect((await other.metrics.metrics.watchdogRestarts.get()).values[0]?.value).toBe(0)
  })

  it('has no phase start while it waits for a scan, and starts a new phase after the scan', async () => {
    const built = build()
    const { client } = await startedRun(built)
    client.emit({ event: 'qr', data: { qr: 'qr-data' } })
    await flush()
    expect(built.manager.running()[0]).toMatchObject({ status: 'qr', phaseStartedAt: undefined })

    await jest.advanceTimersByTimeAsync(30_000)
    client.emit({ event: 'authenticated', data: {} })
    await flush()
    expect(built.manager.running()[0]).toMatchObject({
      status: 'authenticating',
      phaseStartedAt: NOW.getTime() + 30_000
    })
  })

  it('brings the session back after a watchdog reconnect', async () => {
    const built = build()
    const { client } = await startedRun(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')
    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'health check failed 3 times')
    expect(built.manager.running()).toEqual([])
    await untilNextClient(built, 1)
    expect(built.factory.clients).toHaveLength(2)
    expect(built.manager.running()[0]).toMatchObject({ status: 'starting' })
  })
})

describe('SessionManager session_error from the watchdog', () => {
  it('tells the consumers before the new status, with the code and the reason', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')
    built.pipeline.publish.mockClear()

    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'health check failed 3 times')
    expect(built.pipeline.publish.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      'session_error',
      'session_status'
    ])
    expect(built.pipeline.publish.mock.calls[0]).toEqual([
      ID,
      'session_error',
      { code: 'WATCHDOG_HEALTH_CHECK', message: 'health check failed 3 times' }
    ])
  })

  it('still fails the session when session_error cannot be published', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')
    built.pipeline.publish.mockRejectedValueOnce(new Error('redis down'))

    await built.manager.failRun(run, 'WATCHDOG_BLOCKED_STATE', 'WhatsApp Web state TOS_BLOCK')
    expect(built.manager.status(ID)).toBe('failed')
  })

  it('says nothing about a request it ignores', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')
    await built.manager.stop(ID)
    built.pipeline.publish.mockClear()

    await built.manager.failRun(run, 'WATCHDOG_BLOCKED_STATE', 'late')
    expect(built.pipeline.publish).not.toHaveBeenCalled()
  })
})

describe('SessionManager session_error edge cases', () => {
  async function readyRun(built: Built): Promise<RunRef> {
    built.sessions.seed({ id: ID })
    const client = await startSession(built)
    await makeReady(built, client)
    const [run] = built.manager.running()
    if (!run) throw new Error('no run')
    built.pipeline.publish.mockClear()
    return run
  }

  it('tells the consumers before it fails a session, with the code and the reason', async () => {
    const built = build()
    const run = await readyRun(built)
    await built.manager.failRun(run, 'WATCHDOG_BLOCKED_STATE', 'WhatsApp Web state TOS_BLOCK')
    expect(built.pipeline.publish.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      'session_error',
      'session_status'
    ])
    expect(built.pipeline.publish.mock.calls[0]).toEqual([
      ID,
      'session_error',
      { code: 'WATCHDOG_BLOCKED_STATE', message: 'WhatsApp Web state TOS_BLOCK' }
    ])
  })

  it('still reconnects when session_error cannot be published, and logs the kind only', async () => {
    const built = build()
    const run = await readyRun(built)
    const warn = jest.spyOn(Logger.prototype, 'warn')
    built.pipeline.publish.mockRejectedValueOnce(new Error('redis password hunter2'))

    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'health check failed 3 times')
    expect(built.manager.status(ID)).toBe('disconnected')
    const lines = warn.mock.calls.map(call => String(call[0])).join('\n')
    expect(lines).toContain('Publishing session_error failed (Error)')
    expect(lines).not.toContain('hunter2')
  })

  it('does not let a publish that hangs hold the session for ever', async () => {
    const built = build()
    const run = await readyRun(built)
    built.pipeline.publish.mockImplementationOnce(() => new Promise<void>(() => undefined))

    const done = built.manager.reconnectRun(
      run,
      'WATCHDOG_HEALTH_CHECK',
      'health check failed 3 times'
    )
    await jest.advanceTimersByTimeAsync(5000)
    await done
    expect(built.manager.status(ID)).toBe('disconnected')
  })

  it('says nothing about a reconnect it ignores', async () => {
    const built = build()
    const run = await readyRun(built)
    await built.manager.stop(ID)
    built.pipeline.publish.mockClear()
    await built.manager.reconnectRun(run, 'WATCHDOG_HEALTH_CHECK', 'late')
    expect(built.pipeline.publish).not.toHaveBeenCalled()
  })
})

// ---- A saved login that WhatsApp refuses (F15) -----------------------------------------------------

// Lets real file operations finish while fake time moves
async function until(condition: () => boolean, stepMs = 0): Promise<void> {
  // A real deadline: a loaded machine takes longer for the same files
  const deadline = realNow() + 10_000
  while (!condition() && realNow() < deadline) {
    await jest.advanceTimersByTimeAsync(stepMs)
    await new Promise<void>(resolve => {
      realImmediate(resolve)
    })
  }
  expect(condition()).toBe(true)
}

function seedLogin(id = ID, content = 'cookie'): string {
  const dir = join(dataPath, `session-${id}`)
  mkdirSync(join(dir, 'Default'), { recursive: true })
  writeFileSync(join(dir, 'Default', 'Cookies'), content)
  return dir
}

const quarantined = (): string[] => {
  const dir = join(dataPath, '.quarantine')
  return existsSync(dir) ? readdirSync(dir) : []
}

const isProbe = (sessionId: string): boolean => sessionId.startsWith('probe-')

// Runs a linked session whose login stalls `max` times in a row, up to the end of the run
async function stallUntilCap(built: Built, max: number): Promise<void> {
  await built.manager.start(ID)
  for (let n = 1; n < max; n++) {
    await flush()
    await untilNextClient(built, n)
  }
  await flush()
}

describe('SessionManager and a login that WhatsApp refuses', () => {
  const stall = (sessionId: string): Promise<void> =>
    isProbe(sessionId) ? Promise.resolve() : Promise.reject(new WaAuthStalledError())

  function buildStalling(probeReachesQr: boolean, env: Record<string, string> = {}): Built {
    const built: Built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3', ...env },
      {
        initialize: sessionId => {
          if (!isProbe(sessionId)) return stall(sessionId)
          if (probeReachesQr)
            built.factory.clientFor(sessionId)?.emit({ event: 'qr', data: { qr: 'q' } })
          return probeReachesQr ? Promise.resolve() : Promise.reject(new WaOperationError('probe'))
        }
      }
    )
    return built
  }

  it('moves the login to quarantine when a clean profile reaches the QR code', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    seedLogin(ID, 'secret-token')

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'created')

    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    const [entry] = quarantined()
    expect(entry).toMatch(new RegExp(`^session-${ID}-\\d+$`))
    expect(
      readFileSync(join(dataPath, '.quarantine', entry ?? '', 'Default', 'Cookies'), 'utf8')
    ).toBe('secret-token')
    expect(built.sessions.rows.get(ID)).toMatchObject({
      status: 'created',
      autoStart: false,
      phoneNumber: null,
      linkedAt: null,
      lastError: expect.stringMatching(
        /moved to quarantine, not deleted; start the session and scan/
      ) as string
    })
    // The browser of the probe is closed and its throwaway profile is gone
    const probe = built.factory.clients.find(c => isProbe(c.sessionId))
    expect(probe?.callsOf('destroy')).toHaveLength(1)
    expect(probe?.callsOf('discardAuth')).toHaveLength(1)
    // The real client never asked to delete anything
    expect(built.factory.clientFor(ID)?.callsOf('discardAuth')).toHaveLength(0)
    expect(await built.metrics.metrics.authQuarantined.get()).toMatchObject({
      values: [{ value: 1 }]
    })
  })

  it('tells the consumers with session_error AUTH_QUARANTINED before the new status', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'created')

    const events = built.published.map(item => item.event)
    const calls = built.pipeline.publish.mock.calls as [string, string, { code?: string }][]
    const quarantineAt = calls.findIndex(
      ([, event, data]) => event === 'session_error' && data.code === 'AUTH_QUARANTINED'
    )
    expect(quarantineAt).toBeGreaterThan(-1)
    expect(events.lastIndexOf('session_status')).toBeGreaterThan(quarantineAt)
    expect(built.published[built.published.length - 1]?.data.status).toBe('created')
  })

  it('does not start again on its own after the quarantine, even at the next boot', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'created')
    const clients = built.factory.clients.length

    await jest.advanceTimersByTimeAsync(900_000)
    built.manager.onApplicationBootstrap()
    await flush()
    await jest.advanceTimersByTimeAsync(900_000)

    expect(built.factory.clients).toHaveLength(clients)
    expect(built.sessions.rows.get(ID)).toMatchObject({ autoStart: false, linkedAt: null })
  })

  it('keeps the login and fails when a clean profile does not reach the QR code either', async () => {
    const built = buildStalling(false)
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'failed')

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
    expect(built.sessions.rows.get(ID)?.lastError).toMatch(
      /saved login was kept \(a browser on a clean profile/
    )
  })

  it('gives the probe 60 seconds, then keeps the login', async () => {
    const built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: sessionId =>
          isProbe(sessionId) ? new Promise<void>(() => undefined) : stall(sessionId)
      }
    )
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    await stallUntilCap(built, 3)

    await until(() => built.factory.clients.some(c => isProbe(c.sessionId)))
    await jest.advanceTimersByTimeAsync(59_000)
    expect(built.manager.status(ID)).not.toBe('failed')
    await until(() => built.manager.status(ID) === 'failed', 1000)

    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(true)
    expect(quarantined()).toEqual([])
    const probe = built.factory.clients.find(c => isProbe(c.sessionId))
    expect(probe?.callsOf('destroy')).toHaveLength(1)
  })

  it('never quarantines after failures that are not a stalled login (the network is down)', async () => {
    const built = build({ SESSION_INITIALIZE_MAX_ATTEMPTS: '3' }, { initializeFails: true })
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'failed')

    expect(built.factory.clients.some(c => isProbe(c.sessionId))).toBe(false)
    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
    expect(built.sessions.rows.get(ID)?.lastError).not.toMatch(/saved login was kept/)
  })

  it('does not count stalls separated by another kind of failure', async () => {
    let calls = 0
    const built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: () =>
          ++calls === 2
            ? Promise.reject(new WaOperationError('net'))
            : Promise.reject(new WaAuthStalledError())
      }
    )
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'failed')

    expect(built.factory.clients.some(c => isProbe(c.sessionId))).toBe(false)
    expect(quarantined()).toEqual([])
  })

  it('keeps the login of a session that was never linked', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'failed')

    expect(built.factory.clients.some(c => isProbe(c.sessionId))).toBe(false)
    expect(quarantined()).toEqual([])
    expect(built.sessions.rows.get(ID)?.lastError).toMatch(/never linked/)
  })

  it('moves a login on its own only once a day per session', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    mkdirSync(join(dataPath, '.quarantine', `session-${ID}-${NOW.getTime() - 3_600_000}`), {
      recursive: true
    })

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'failed')

    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(true)
    expect(built.factory.clients.some(c => isProbe(c.sessionId))).toBe(false)
    expect(built.sessions.rows.get(ID)?.lastError).toMatch(/already moved to quarantine/)
  })

  it('moves a login again when the last quarantine is older than a day, or was another session', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    mkdirSync(join(dataPath, '.quarantine', `session-${ID}-${NOW.getTime() - 25 * 3_600_000}`), {
      recursive: true
    })
    mkdirSync(join(dataPath, '.quarantine', `session-other-${NOW.getTime() - 1000}`), {
      recursive: true
    })

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'created')

    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    expect(quarantined()).toHaveLength(3)
  })

  it('does not count stalls from before a sign of life such as a QR code', async () => {
    let calls = 0
    const built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: sessionId => {
          if (isProbe(sessionId)) return Promise.resolve()
          return ++calls === 3 ? Promise.resolve() : Promise.reject(new WaAuthStalledError())
        }
      }
    )
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    await built.manager.start(ID)
    await flush()
    await untilNextClient(built, 1)
    await flush()
    await untilNextClient(built, 2)
    built.factory.clientFor(ID)?.emit({ event: 'qr', data: { qr: 'q' } })
    await flush()
    built.factory.clientFor(ID)?.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()
    await untilNextClient(built, 3)
    await flush()

    // Two stalls before the QR code and one after: without the reset the third would reach the cap
    // of 3 and start the probe; with it, it is the first of a new run
    expect(built.manager.status(ID)).toBe('disconnected')
    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(true)
    expect(built.factory.clients.some(c => isProbe(c.sessionId))).toBe(false)
  })

  it('moves the login even when closing the probe fails, and says nothing about the probe', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    const realCreate = built.factory.clients
    void realCreate
    await built.manager.start(ID)
    await flush()
    await untilNextClient(built, 1)
    await flush()
    await untilNextClient(built, 2)
    await flush()
    await until(() => built.factory.clients.some(c => isProbe(c.sessionId)))
    const probe = built.factory.clients.find(c => isProbe(c.sessionId))
    probe?.script('destroy', () => Promise.reject(new WaOperationError('destroy')))
    probe?.script('discardAuth', () => Promise.reject(new WaOperationError('discardAuth')))
    await until(() => built.manager.status(ID) === 'created')

    expect(quarantined()).toHaveLength(1)
    // Nothing of the probe reaches the consumers, and the real session never shows its QR code
    expect(built.pipeline.open.mock.calls.every(([sid]) => !isProbe(String(sid)))).toBe(true)
    expect(built.published.every(item => !isProbe(item.sessionId))).toBe(true)
    expect(built.published.some(item => item.data.status === 'qr')).toBe(false)
  })

  it('keeps the login when the gateway shuts down during the probe', async () => {
    const built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: sessionId =>
          isProbe(sessionId) ? new Promise<void>(() => undefined) : stall(sessionId)
      }
    )
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    await stallUntilCap(built, 3)
    await until(() => built.factory.clients.some(c => isProbe(c.sessionId)))

    const shutdown = built.manager.beforeApplicationShutdown()
    // Well before the 60 s of the probe
    await jest.advanceTimersByTimeAsync(5000)
    await shutdown

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
    expect(built.manager.status(ID)).not.toBe('failed')
  })

  it('keeps the login and fails when it cannot be moved', async () => {
    const built = buildStalling(true)
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    // A file where the quarantine folder must be
    writeFileSync(join(dataPath, '.quarantine'), 'in the way')

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'failed')

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(built.sessions.rows.get(ID)?.lastError).toMatch(/could not be moved/)
  })

  it('removes a quarantine older than SESSION_AUTH_QUARANTINE_TTL_DAYS at boot, and no other', async () => {
    const built = build({ SESSION_AUTH_QUARANTINE_TTL_DAYS: '7' })
    const day = 86_400_000
    const old = `session-${ID}-${NOW.getTime() - 8 * day}`
    const recent = `session-${ID}-${NOW.getTime() - 6 * day}`
    mkdirSync(join(dataPath, '.quarantine', old), { recursive: true })
    mkdirSync(join(dataPath, '.quarantine', recent), { recursive: true })
    seedLogin('other')

    built.manager.onApplicationBootstrap()
    await until(() => quarantined().length === 1)

    expect(quarantined()).toEqual([recent])
    expect(existsSync(join(dataPath, 'session-other'))).toBe(true)
  })
})

describe('SessionManager logout of a session that is not ready', () => {
  it('quarantines the login without asking WhatsApp to log out (the page never loaded)', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    seedLogin(ID, 'secret-token')
    const client = await startSession(built)
    // What the page of a login that never connected answers
    client.script('logout', () => Promise.reject(new WaOperationError('logout')))
    expect(built.manager.status(ID)).toBe('starting')

    await expect(built.manager.logout(ID)).resolves.toMatchObject({
      status: 'created',
      autoStart: false,
      linkedAt: null,
      phoneNumber: null
    })

    expect(client.callsOf('logout')).toHaveLength(0)
    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(client.callsOf('discardAuth')).toHaveLength(0)
    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    expect(quarantined()).toHaveLength(1)
    expect(built.manager.status(ID)).toBe('created')
  })

  it('does it for a session that is failed and has no client at all', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'failed', linkedAt: NOW, lastError: 'x' })
    seedLogin(ID, 'secret-token')

    await expect(built.manager.logout(ID)).resolves.toMatchObject({
      status: 'created',
      lastError: null,
      linkedAt: null
    })

    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    expect(quarantined()).toHaveLength(1)
  })

  it('leaves the login alone when it fails to move it, and still ends the run', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    seedLogin()
    writeFileSync(join(dataPath, '.quarantine'), 'in the way')

    await expect(built.manager.logout(ID)).resolves.toMatchObject({
      status: 'created',
      lastError: expect.stringMatching(/could not be moved to quarantine/) as string
    })

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(built.sessions.rows.get(ID)?.lastError).toMatch(/could not be moved to quarantine/)
  })

  it('still logs out of WhatsApp for a session that is ready, and a failing logout keeps the login', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    seedLogin()
    const client = await startSession(built)
    await makeReady(built, client)
    client.script('logout', () => Promise.reject(new WaOperationError('logout')))

    await expect(built.manager.logout(ID)).rejects.toBeInstanceOf(WaOperationError)

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
    expect(built.manager.status(ID)).toBe('ready')
  })

  it.each(['../escape', 'a/b'])(
    'never touches a path outside the data folder for the id %s',
    async id => {
      const built = build()
      // Where the id would lead if it were joined without a check
      const target = join(dataPath, '..', 'escape')
      mkdirSync(join(target, 'Default'), { recursive: true })
      writeFileSync(join(target, 'Default', 'Cookies'), 'keep')
      try {
        built.sessions.seed({ id, status: 'stopped', linkedAt: NOW })
        await expect(built.manager.logout(id)).resolves.toMatchObject({
          status: 'created',
          lastError: expect.stringMatching(/could not be moved to quarantine/) as string
        })
        expect(readFileSync(join(target, 'Default', 'Cookies'), 'utf8')).toBe('keep')
        expect(quarantined()).toEqual([])
      } finally {
        rmSync(target, { recursive: true, force: true })
      }
    }
  )
})

// ---- Deleting a session must not leave its login behind (F19) -------------------------------------

describe('SessionManager remove and the saved login', () => {
  it('moves the login of a session that is not running to quarantine, never deleting it', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    seedLogin(ID, 'secret-token')

    await built.manager.remove(ID)

    expect(built.sessions.rows.has(ID)).toBe(false)
    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    const [entry] = quarantined()
    expect(entry).toMatch(new RegExp(`^removed-session-${ID}-\\d+$`))
    expect(
      readFileSync(join(dataPath, '.quarantine', entry ?? '', 'Default', 'Cookies'), 'utf8')
    ).toBe('secret-token')
  })

  it('moves the login when the logout before the delete failed, after the browser is gone', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin(ID, 'secret-token')
    const client = await startSession(built)
    client.script('logout', () => Promise.reject(new WaOperationError('gone')))

    await built.manager.remove(ID)

    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(client.callsOf('discardAuth')).toHaveLength(0)
    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    expect(quarantined()).toHaveLength(1)
  })

  it('does not let a session created again under the same id find the old login', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    seedLogin(ID)
    await built.manager.remove(ID)

    await built.manager.create(ID)
    await built.manager.start(ID)

    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    const [entry, ...more] = quarantined()
    expect(more).toEqual([])
    expect(
      readFileSync(join(dataPath, '.quarantine', entry ?? '', 'Default', 'Cookies'), 'utf8')
    ).toBe('cookie')
  })

  it('creates no quarantine folder for a session that has no login', async () => {
    const built = build()
    built.sessions.seed({ id: ID })

    await built.manager.remove(ID)

    expect(existsSync(join(dataPath, '.quarantine'))).toBe(false)
  })

  it('keeps the session, and its login where it was, when the login cannot be moved', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    seedLogin(ID, 'secret-token')
    // A file where the quarantine folder must be
    writeFileSync(join(dataPath, '.quarantine'), 'in the way')

    const removed = jest.fn(() => Promise.resolve())
    built.manager.onRemoved(removed)

    await expect(built.manager.remove(ID)).rejects.toThrow(/saved login could not be moved/)

    expect(built.sessions.rows.has(ID)).toBe(true)
    expect(built.manager.status(ID)).toBe('stopped')
    expect(removed).not.toHaveBeenCalled()
    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
  })

  it('tells every listener of a removed session even when one of them fails', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    const failing = jest.fn(() => Promise.reject(new Error('a listener failed')))
    const later = jest.fn(() => Promise.resolve())
    built.manager.onRemoved(failing)
    built.manager.onRemoved(later)

    // The row is gone: the deletion happened, and what is left is retried
    await expect(built.manager.remove(ID)).resolves.toBeUndefined()

    // The sockets of the gateway must not wait for the 30 s check because another listener threw
    expect(later).toHaveBeenCalledWith(ID)
  })

  it('keeps a running session that cannot move its login, with the browser already closed', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin(ID, 'secret-token')
    writeFileSync(join(dataPath, '.quarantine'), 'in the way')
    const client = await startSession(built)
    client.script('logout', () => Promise.reject(new WaOperationError('gone')))

    await expect(built.manager.remove(ID)).rejects.toThrow(/saved login could not be moved/)

    expect(client.callsOf('destroy')).toHaveLength(1)
    expect(built.sessions.rows.has(ID)).toBe(true)
    expect(built.manager.status(ID)).toBe('stopped')
    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
  })

  it('deletes a row whose id could not name a folder without touching anything outside the data folder', async () => {
    const built = build()
    const target = join(dataPath, '..', 'escape')
    mkdirSync(join(target, 'Default'), { recursive: true })
    writeFileSync(join(target, 'Default', 'Cookies'), 'keep')
    try {
      built.sessions.seed({ id: '../escape', status: 'stopped', linkedAt: NOW })

      await built.manager.remove('../escape')

      expect(built.sessions.rows.has('../escape')).toBe(false)
      expect(readFileSync(join(target, 'Default', 'Cookies'), 'utf8')).toBe('keep')
      expect(quarantined()).toEqual([])
    } finally {
      rmSync(target, { recursive: true, force: true })
    }
  })

  it('puts the login back when the row cannot be deleted, so the session still has it', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    seedLogin(ID, 'secret-token')
    built.sessions.delete.mockRejectedValueOnce(new Error('db'))

    await expect(built.manager.remove(ID)).rejects.toThrow('db')

    expect(built.sessions.rows.has(ID)).toBe(true)
    expect(readFileSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'), 'utf8')).toBe(
      'secret-token'
    )
    expect(quarantined()).toEqual([])
  })

  it('does not make a deletion by a session that may exist again count as an automatic quarantine', async () => {
    const built = build({ SESSION_INITIALIZE_MAX_ATTEMPTS: '3' })
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    seedLogin(ID)
    await built.manager.remove(ID)
    expect(quarantined()).toHaveLength(1)

    // A new session with that id links, and its login stalls: the 24 h rule does not block it
    const stalled: Built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: sessionId => {
          if (isProbe(sessionId)) {
            stalled.factory.clientFor(sessionId)?.emit({ event: 'qr', data: { qr: 'q' } })
            return Promise.resolve()
          }
          return Promise.reject(new WaAuthStalledError())
        }
      }
    )
    stalled.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin(ID)
    await stallUntilCap(stalled, 3)
    await until(() => stalled.manager.status(ID) === 'created')

    expect(quarantined()).toHaveLength(2)
  })

  it('does not move anything of another session', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    seedLogin(ID)
    seedLogin('other')

    await built.manager.remove(ID)

    expect(existsSync(join(dataPath, 'session-other', 'Default', 'Cookies'))).toBe(true)
  })
})

// ---- The probe is not proof of a dead login (F19) --------------------------------------------------

describe('SessionManager and the last start with the saved login', () => {
  // The saved login stalls `stalls` times, then connects (or not): what a short outage looks like
  function buildOutage(options: { stalls: number; then: 'connect' | 'qr' | 'stall' | 'fail' }): {
    built: Built
    realStarts: () => number
    loginSeenByStart: boolean[]
  } {
    let real = 0
    const loginSeenByStart: boolean[] = []
    const built: Built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: sessionId => {
          if (isProbe(sessionId)) {
            built.factory.clientFor(sessionId)?.emit({ event: 'qr', data: { qr: 'q' } })
            return Promise.resolve()
          }
          real++
          loginSeenByStart.push(existsSync(join(dataPath, `session-${ID}`)))
          if (real <= options.stalls) return Promise.reject(new WaAuthStalledError())
          const client = built.factory.clientFor(ID)
          if (options.then === 'connect') {
            client?.emit({ event: 'authenticated', data: {} })
            client?.emit({ event: 'ready', data: {} })
            return Promise.resolve()
          }
          if (options.then === 'qr') {
            client?.emit({ event: 'qr', data: { qr: 'q' } })
            return Promise.resolve()
          }
          return options.then === 'stall'
            ? Promise.reject(new WaAuthStalledError())
            : Promise.reject(new WaOperationError('no chromium'))
        }
      }
    )
    return { built, realStarts: () => real, loginSeenByStart }
  }

  it('does not move a valid login that stalled during an outage and connects after the probe', async () => {
    const { built, realStarts } = buildOutage({ stalls: 3, then: 'connect' })
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE })
    seedLogin(ID, 'secret-token')

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'ready')

    expect(realStarts()).toBe(4)
    expect(readFileSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'), 'utf8')).toBe(
      'secret-token'
    )
    expect(quarantined()).toEqual([])
    expect(built.sessions.rows.get(ID)).toMatchObject({ autoStart: true, linkedAt: NOW })
    expect(await built.metrics.metrics.authQuarantined.get()).toMatchObject({
      values: [{ value: 0 }]
    })
  })

  it('counts a QR code of that last start as a sign of life and keeps the login', async () => {
    const { built } = buildOutage({ stalls: 3, then: 'qr' })
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'qr')

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
  })

  it('moves the login only after that last start has stalled too, with the login still in place for it', async () => {
    const { built, realStarts, loginSeenByStart } = buildOutage({ stalls: 3, then: 'stall' })
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'created')

    expect(realStarts()).toBe(4)
    expect(loginSeenByStart).toEqual([true, true, true, true])
    expect(existsSync(join(dataPath, `session-${ID}`))).toBe(false)
    expect(quarantined()).toHaveLength(1)
    expect(built.factory.clients.filter(c => isProbe(c.sessionId))).toHaveLength(1)
  })

  it('keeps the login and fails when the last start fails for another reason', async () => {
    const { built } = buildOutage({ stalls: 3, then: 'fail' })
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()

    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'failed')

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
  })

  it('does not take a probe of an earlier run for this one: after a sign of life it probes again', async () => {
    let real = 0
    const built: Built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: sessionId => {
          if (isProbe(sessionId)) {
            built.factory.clientFor(sessionId)?.emit({ event: 'qr', data: { qr: 'q' } })
            return Promise.resolve()
          }
          // The fourth start (the one after the first probe) shows a QR code; every other one stalls
          if (++real === 4) {
            built.factory.clientFor(ID)?.emit({ event: 'qr', data: { qr: 'q' } })
            return Promise.resolve()
          }
          return Promise.reject(new WaAuthStalledError())
        }
      }
    )
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    await stallUntilCap(built, 3)
    await until(() => built.manager.status(ID) === 'qr')
    expect(built.factory.clients.filter(c => isProbe(c.sessionId))).toHaveLength(1)

    // The QR code was a sign of life: three new stalls need a new probe before anything moves
    built.factory.clientFor(ID)?.emit({ event: 'session_error', data: { code: 'x', message: 'x' } })
    await flush()
    await until(() => built.manager.status(ID) === 'created', 5000)

    expect(built.factory.clients.filter(c => isProbe(c.sessionId))).toHaveLength(2)
    expect(quarantined()).toHaveLength(1)
  })
})

// ---- Several probes, and a shutdown that comes before one (F19) ---------------------------------

describe('SessionManager probes and the shutdown', () => {
  const OTHER = 'sales-line'
  const never = (): Promise<void> => new Promise<void>(() => undefined)

  function buildTwo(): Built {
    return build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: sessionId =>
          isProbe(sessionId) ? never() : Promise.reject(new WaAuthStalledError())
      }
    )
  }

  it('aborts every probe that is running, not only the last one', async () => {
    const built = buildTwo()
    for (const id of [ID, OTHER]) {
      built.sessions.seed({ id, linkedAt: NOW })
      seedLogin(id)
    }
    await built.manager.start(ID)
    await built.manager.start(OTHER)
    await until(() => built.factory.clients.filter(c => isProbe(c.sessionId)).length === 2, 5000)

    const shutdown = built.manager.beforeApplicationShutdown()
    // Well before the 60 s that the probe of a session gets
    await jest.advanceTimersByTimeAsync(5000)
    await shutdown

    for (const id of [ID, OTHER]) {
      expect(existsSync(join(dataPath, `session-${id}`, 'Default', 'Cookies'))).toBe(true)
    }
    expect(quarantined()).toEqual([])
    for (const probe of built.factory.clients.filter(c => isProbe(c.sessionId))) {
      expect(probe.callsOf('destroy')).toHaveLength(1)
    }
  })

  it('keeps the login when the shutdown comes during the last start after the probe', async () => {
    let real = 0
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const built: Built = build(
      { SESSION_INITIALIZE_MAX_ATTEMPTS: '3' },
      {
        initialize: async sessionId => {
          if (isProbe(sessionId)) {
            built.factory.clientFor(sessionId)?.emit({ event: 'qr', data: { qr: 'q' } })
            return
          }
          // The fourth start waits for the shutdown, then stalls
          if (++real === 4) await gate
          throw new WaAuthStalledError()
        }
      }
    )
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    await built.manager.start(ID)
    await until(() => real === 4, 5000)

    const shutdown = built.manager.beforeApplicationShutdown()
    release()
    await jest.advanceTimersByTimeAsync(5000)
    await shutdown

    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
    expect(built.manager.status(ID)).not.toBe('created')
  })

  it('does not start a probe browser when the shutdown came while the login was being looked at', async () => {
    const built = buildTwo()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin()
    // The read of the row that follows the third stall waits for the shutdown
    let release: () => void = () => undefined
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const real = built.sessions.findById.getMockImplementation()
    if (!real) throw new Error('findById has no implementation')
    built.sessions.findById.mockImplementation(async id => {
      if (built.factory.clients.length >= 3) await gate
      return real(id)
    })
    await built.manager.start(ID)
    await until(() => built.factory.clients.length === 3, 5000)
    await flush()

    const shutdown = built.manager.beforeApplicationShutdown()
    release()
    await jest.advanceTimersByTimeAsync(5000)
    await shutdown

    expect(built.factory.clients.some(c => isProbe(c.sessionId))).toBe(false)
    expect(existsSync(join(dataPath, `session-${ID}`, 'Default', 'Cookies'))).toBe(true)
    expect(quarantined()).toEqual([])
  })
})

describe('SessionManager and what a deleted session leaves in Redis', () => {
  it('tells who listens for a removal after the discard, never at a create', async () => {
    const built = build()
    const order: string[] = []
    built.manager.onDiscard(() => {
      order.push('discard')
      return Promise.resolve()
    })
    built.manager.onRemoved(() => {
      order.push('removed')
      return Promise.resolve()
    })

    await built.manager.create(ID)
    await built.manager.remove(ID)

    expect(order).toEqual(['discard', 'discard', 'removed'])
  })

  const deleted = async (listener: jest.Mock<Promise<void>, [string]>): Promise<Built> => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped', linkedAt: NOW })
    built.manager.onDiscard(listener)
    await built.manager.remove(ID)
    return built
  }
  const failingOnce = (): jest.Mock<Promise<void>, [string]> =>
    jest
      .fn<Promise<void>, [string]>()
      .mockRejectedValueOnce(new Error('redis is frozen'))
      .mockResolvedValue(undefined)

  // Closing the send lane can still publish (a queued job that fails), which writes `seq` and the
  // replay stream again, and counts in memory
  it('deletes the keys and forgets the count after the listeners have discarded', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped' })
    const order: string[] = []
    built.manager.onDiscard(() => {
      order.push('listener')
      return Promise.resolve()
    })
    built.redis.del.mockImplementation(() => {
      order.push('del')
      return Promise.resolve(1)
    })
    built.pipeline.forget.mockImplementation(() => {
      order.push('forget')
    })

    await built.manager.remove(ID)
    expect(order.slice(-3)).toEqual(['listener', 'del', 'forget'])

    order.length = 0
    await built.manager.create(ID)
    expect(order).toEqual(['listener', 'del', 'forget'])
  })

  it('retries the discard until it works, then stops', async () => {
    const listener = failingOnce()
    await deleted(listener)

    await jest.advanceTimersByTimeAsync(600_000)

    expect(listener).toHaveBeenCalledTimes(2)
  })

  // A retry armed while a request is served would log with its `req` for as long as it repeats
  it('arms a retry outside the context of the request that failed', async () => {
    const request = new AsyncLocalStorage<string>()
    const armedIn: (string | undefined)[] = []
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped' })
    built.redis.del.mockRejectedValueOnce(new Error('redis is frozen'))
    const arm = global.setTimeout
    jest.spyOn(global, 'setTimeout').mockImplementation((...args: Parameters<typeof arm>) => {
      // The deadlines of the Redis calls last as long: only the timer of the retry counts
      if (args[0].name === 'retry') armedIn.push(request.getStore())
      return arm(...args)
    })

    await request.run('DELETE', () => built.manager.remove(ID))

    expect(armedIn).toEqual([undefined])
  })

  it('retries when only the Redis keys could not be deleted', async () => {
    const built = build()
    built.sessions.seed({ id: ID, status: 'stopped' })
    built.redis.del.mockRejectedValueOnce(new Error('redis is frozen'))

    await expect(built.manager.remove(ID)).resolves.toBeUndefined()
    await jest.advanceTimersByTimeAsync(600_000)

    expect(built.redis.del).toHaveBeenCalledTimes(2)
  })

  // A session that takes the id must never find the queue, the budgets or the keys of the old one
  it('discards what an id left before it creates a session with it', async () => {
    const built = build()
    const order: string[] = []
    built.manager.onDiscard(id => {
      order.push(`discard:${id}`)
      return Promise.resolve()
    })
    built.sessions.create.mockImplementationOnce(data => {
      order.push('row')
      return Promise.resolve(built.sessions.seed({ id: data.id }))
    })

    await built.manager.create(ID)

    expect(order).toEqual([`discard:${ID}`, 'row'])
    expect(built.redis.del).toHaveBeenCalledWith(
      `seq:${ID}`,
      `events:${ID}`,
      `dedupe:${ID}:message:a`
    )
  })

  it('does not create the session while the leftovers cannot be discarded', async () => {
    const built = build()
    built.manager.onDiscard(() => Promise.reject(new Error('redis is frozen')))

    await expect(built.manager.create(ID)).rejects.toMatchObject({
      code: 'QUEUE_UNAVAILABLE'
    })

    expect(built.sessions.rows.has(ID)).toBe(false)
    expect(() => built.manager.status(ID)).toThrow(NotFoundError)
  })

  it('discards nothing for an id that has a session', async () => {
    const built = build()
    built.sessions.seed({ id: ID })
    const listener = jest.fn(() => Promise.resolve())
    built.manager.onDiscard(listener)

    await expect(built.manager.create(ID)).rejects.toBeInstanceOf(ConflictError)

    expect(listener).not.toHaveBeenCalled()
    expect(built.redis.del).not.toHaveBeenCalled()
  })

  it('drops the retry once a new session has taken the id', async () => {
    const listener = failingOnce()
    const built = await deleted(listener)

    await built.manager.create(ID)
    await jest.advanceTimersByTimeAsync(600_000)

    // The deletion and the creation; a retry now would discard the work of the new session
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('does not retry after the shutdown began', async () => {
    const listener = jest.fn<Promise<void>, [string]>().mockRejectedValue(new Error('redis'))
    const built = await deleted(listener)

    await built.manager.beforeApplicationShutdown()
    await jest.advanceTimersByTimeAsync(600_000)

    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe('SessionManager and a status that could not be saved', () => {
  const linked = async (): Promise<{ built: Built; client: FakeWhatsAppClient }> => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW, phoneNumber: PHONE, pushName: 'Fake' })
    const client = await startSession(built)
    await makeReady(built, client)
    return { built, client }
  }
  const breakDatabase = (built: Built): (() => void) => {
    const real = built.sessions.update.getMockImplementation()
    if (!real) throw new Error('update has no implementation')
    built.sessions.update.mockImplementation(() => Promise.reject(new Error('db down')))
    return () => {
      built.sessions.update.mockImplementation(real)
    }
  }
  const forgotten = { status: 'created', autoStart: false, linkedAt: null, phoneNumber: null }

  it('fails a logout whose row was not written, and writes it once the database is back', async () => {
    const { built } = await linked()
    const repair = breakDatabase(built)

    await expect(built.manager.logout(ID)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' })
    expect(built.sessions.rows.get(ID)).toMatchObject({ autoStart: true })

    repair()
    await jest.advanceTimersByTimeAsync(600_000)

    expect(built.sessions.rows.get(ID)).toMatchObject(forgotten)
  })

  it('still moves the login of a logout whose row was not written', async () => {
    const built = build()
    built.sessions.seed({ id: ID, linkedAt: NOW })
    seedLogin(ID, 'secret-token')
    await startSession(built)
    breakDatabase(built)

    await expect(built.manager.logout(ID)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' })

    expect(quarantined()).toHaveLength(1)
  })

  it('writes the row of a LOGOUT from WhatsApp once the database is back', async () => {
    const { built, client } = await linked()
    const repair = breakDatabase(built)

    client.emit({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await jest.advanceTimersByTimeAsync(1000)
    repair()
    await jest.advanceTimersByTimeAsync(600_000)

    expect(built.sessions.rows.get(ID)).toMatchObject(forgotten)
  })

  it('fails a stop whose row was not written, so the session does not come back unnoticed', async () => {
    const { built } = await linked()
    const repair = breakDatabase(built)

    await expect(built.manager.stop(ID)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' })
    repair()
    await jest.advanceTimersByTimeAsync(600_000)

    expect(built.sessions.rows.get(ID)).toMatchObject({ status: 'stopped', autoStart: false })
  })

  it('carries what was not written into the next write of the row', async () => {
    const { built } = await linked()
    const repair = breakDatabase(built)
    await expect(built.manager.logout(ID)).rejects.toThrow()
    repair()

    // Before any retry fired: a start must not leave the forgotten account in the row
    await built.manager.start(ID)

    expect(built.sessions.rows.get(ID)).toMatchObject({
      autoStart: true,
      linkedAt: null,
      phoneNumber: null
    })
  })

  it('links the account again after a logout that was never written', async () => {
    const { built } = await linked()
    const repair = breakDatabase(built)
    await expect(built.manager.logout(ID)).rejects.toThrow()
    repair()

    const client = await startSession(built)
    await makeReady(built, client)
    await jest.advanceTimersByTimeAsync(600_000)

    expect(built.sessions.rows.get(ID)?.linkedAt).toBeInstanceOf(Date)
    expect(built.sessions.rows.get(ID)).toMatchObject({ status: 'ready', phoneNumber: PHONE })
  })

  it('does not write over what somebody else wrote since', async () => {
    const { built } = await linked()
    const repair = breakDatabase(built)
    await expect(built.manager.stop(ID)).rejects.toThrow()
    repair()

    built.manager.superseded(ID, { autoStart: true })
    await jest.advanceTimersByTimeAsync(600_000)

    // The status is still written; `autoStart` is no longer the manager's to say
    expect(built.sessions.rows.get(ID)).toMatchObject({ status: 'stopped', autoStart: true })
  })

  // The retry holds a copy of the old fields while the database is slow
  it.each([
    ['fails', false],
    ['gets through', true]
  ])(
    'keeps what somebody else wrote while a retry that %s was on its way',
    async (_name, works) => {
      const { built } = await linked()
      const repair = breakDatabase(built)
      await expect(built.manager.stop(ID)).rejects.toThrow()
      repair()
      const real = built.sessions.update.getMockImplementation()
      if (!real) throw new Error('update has no implementation')
      let finish: () => void = () => undefined
      built.sessions.update.mockImplementationOnce(
        (id, patch) =>
          new Promise((resolve, reject) => {
            finish = () => {
              if (works) real(id, patch).then(resolve, reject)
              else reject(new Error('db down'))
            }
          })
      )
      await jest.advanceTimersByTimeAsync(5000)

      await real(ID, { autoStart: true })
      built.manager.superseded(ID, { autoStart: true })
      finish()
      await jest.advanceTimersByTimeAsync(600_000)

      expect(built.sessions.rows.get(ID)).toMatchObject({ status: 'stopped', autoStart: true })
    }
  )

  it('answers that the row is behind when the database does not even read after a stop', async () => {
    const { built } = await linked()
    breakDatabase(built)
    const read = built.sessions.findById.getMockImplementation()
    if (!read) throw new Error('findById has no implementation')
    built.sessions.findById
      .mockImplementationOnce(read)
      .mockImplementation(() => Promise.reject(new Error('db down')))

    await expect(built.manager.stop(ID)).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' })
  })

  it('writes what is pending at the shutdown', async () => {
    const { built } = await linked()
    const repair = breakDatabase(built)
    await expect(built.manager.logout(ID)).rejects.toThrow()
    repair()

    await built.manager.beforeApplicationShutdown()

    expect(built.sessions.rows.get(ID)).toMatchObject(forgotten)
  })

  it('forgets what was pending of a session that is deleted', async () => {
    const { built } = await linked()
    const repair = breakDatabase(built)
    await expect(built.manager.stop(ID)).rejects.toThrow()
    repair()
    await built.manager.remove(ID)
    const writes = built.sessions.update.mock.calls.length

    await jest.advanceTimersByTimeAsync(600_000)

    expect(built.sessions.update.mock.calls).toHaveLength(writes)
  })
})

describe('SessionManager and a quarantine that expires while the gateway runs', () => {
  const SIX_HOURS = 6 * 3_600_000

  // The interval is called by hand: six hours of fake time would run every other timer too
  it('removes it without waiting for a restart, until the shutdown', async () => {
    const every = jest.spyOn(global, 'setInterval')
    const cleared = jest.spyOn(global, 'clearInterval')
    const built = build()
    built.manager.onApplicationBootstrap()
    await flush()
    const at = every.mock.calls.findIndex(([, delay]) => delay === SIX_HOURS)
    const purge = every.mock.calls[at]?.[0]
    const old = join(dataPath, '.quarantine', `removed-session-${ID}-1000000000`)
    mkdirSync(old, { recursive: true })

    purge?.()

    await until(() => !existsSync(old))
    await built.manager.beforeApplicationShutdown()
    expect(cleared).toHaveBeenCalledWith(every.mock.results[at]?.value)
  })
})

describe('SessionManager and a probe profile that was left behind', () => {
  it('removes it at boot', async () => {
    const built = build()
    const left = join(dataPath, 'session-probe-0123456789ab')
    mkdirSync(left, { recursive: true })
    const old = new Date(NOW.getTime() - 2 * 3_600_000)
    utimesSync(left, old, old)

    built.manager.onApplicationBootstrap()

    await until(() => !existsSync(left))
  })
})
