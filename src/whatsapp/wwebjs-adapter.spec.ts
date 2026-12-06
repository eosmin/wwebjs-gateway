import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { Logger } from '@nestjs/common'
import wwebjs, { type Message } from 'whatsapp-web.js'

import { TEST_ENV } from '../../tests/helpers/env.js'
import { parseEnv } from '../config/env.schema.js'
import { MessageDto } from '../types/dto.js'
import { WA_EVENTS, type WaEventName } from '../types/events.js'

import { CALL_HOOK_PROBE } from './call-hook-probe.js'
import { releaseProfileLock } from './profile-lock.js'
import {
  WaAuthStalledError,
  WaChatNotFoundError,
  WaDisconnectedError,
  WaMappingError,
  WaOperationError,
  WaProfileLockedError,
  WaTimeoutError
} from './wa-errors.js'
import type { ClientEvent } from './whatsapp-client.port.js'
import {
  buildClientOptions,
  createWwebjsClientFactory,
  WwebjsAdapter,
  type WwebjsAdapterConfig
} from './wwebjs-adapter.js'

// Nothing here opens a browser: the adapter is wired to a real `Client` of the pinned library, which
// is only constructed, and the specs drive it with `emit` and spies. That proves the wiring and the
// contract against the real library; what WhatsApp Web answers is covered by the manual smoke test.

// Default import: Node cannot see the named exports of this CommonJS package (see the adapter)
const { Client, NoAuth, LocalAuth, Events, Location, MessageMedia, Poll } = wwebjs

type WaClient = InstanceType<typeof Client>
type ClientMethod = {
  [K in keyof WaClient]: WaClient[K] extends (...args: never[]) => unknown ? K : never
}[keyof WaClient]

// `jest.spyOn` loses its types on the `Client` class (its Puppeteer members do not resolve under the
// CommonJS settings of the specs), so a method is replaced by a mock; the name is still checked
function stub(
  client: WaClient,
  method: Exclude<ClientMethod, 'on' | 'emit'>
): jest.Mock<Promise<unknown>, unknown[]> {
  const mock = jest.fn<Promise<unknown>, unknown[]>()
  Object.assign(client, { [method]: mock })
  return mock
}

const config = (overrides: Record<string, string> = {}): WwebjsAdapterConfig =>
  parseEnv({ ...TEST_ENV, ...overrides })

const GATEWAY_ONLY_EVENTS: readonly WaEventName[] = [
  'session_status',
  'message_batch',
  'message_sent',
  'message_failed',
  'chat_suppressed',
  'chat_unreachable',
  'ping',
  'session_error'
]

interface Harness {
  client: InstanceType<typeof Client>
  adapter: WwebjsAdapter
  events: ClientEvent[]
}

function harness(
  overrides: Record<string, string> = {},
  releaseLock: typeof releaseProfileLock = () => Promise.resolve('free')
): Harness {
  jest.spyOn(Logger.prototype, 'debug').mockImplementation()
  const client = new Client({ authStrategy: new NoAuth() })
  const adapter = new WwebjsAdapter('support-line', client, config(overrides), releaseLock)
  const events: ClientEvent[] = []
  adapter.onEvent(event => events.push(event))
  return { client, adapter, events }
}

function ready({ client }: Harness): void {
  client.emit(Events.READY)
}

const wid = (serialized: string) => ({ _serialized: serialized })

// What wwebjs holds for a message: the typings describe it loosely, so the spec says what it carries
function waMessage(overrides: Record<string, unknown> = {}): Message {
  return {
    id: wid('false_5215500000001@c.us_3EB0AAAA'),
    ack: 1,
    deviceType: 'android',
    body: 'Hola',
    broadcast: false,
    isStatus: false,
    isGif: false,
    isEphemeral: false,
    from: '5215500000001@c.us',
    fromMe: false,
    hasMedia: false,
    hasQuotedMsg: false,
    hasReaction: false,
    isForwarded: false,
    forwardingScore: 0,
    isStarred: false,
    vCards: [],
    mentionedIds: [],
    groupMentions: [],
    timestamp: 1_792_000_000,
    to: '5215500000002@c.us',
    type: 'chat',
    links: [],
    rawData: {},
    ...overrides
  } as unknown as Message
}

const waChat = (overrides: Record<string, unknown> = {}) => ({
  id: wid('5215500000001@c.us'),
  archived: false,
  isGroup: false,
  isReadOnly: false,
  isMuted: false,
  muteExpiration: 0,
  name: 'Ana',
  timestamp: 1_792_000_000,
  unreadCount: 0,
  pinned: false,
  isLocked: false,
  ...overrides
})

afterEach(() => {
  jest.restoreAllMocks()
})

const lastEvent = (events: ClientEvent[]): ClientEvent => {
  const event = events.at(-1)
  if (!event) throw new Error('no event was delivered')
  return event
}

describe('buildClientOptions', () => {
  it('leaves the stop signals to the gateway: puppeteer would end the browser, or the process', () => {
    const options = buildClientOptions(config(), 'support-line', {})

    expect(options.puppeteer).toMatchObject({
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false
    })
  })

  it('builds a LocalAuth client per session and never sets userDataDir', () => {
    const options = buildClientOptions(config(), 'support-line', {})

    expect(options.authStrategy).toBeInstanceOf(LocalAuth)
    expect(options.authStrategy).toMatchObject({ clientId: 'support-line' })
    expect(options.puppeteer).toMatchObject({ headless: true })
    const launch = JSON.stringify(options.puppeteer)
    for (const arg of ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']) {
      expect(launch).toContain(arg)
    }
    expect(options.puppeteer).not.toHaveProperty('userDataDir')
    expect(options.puppeteer).not.toHaveProperty('executablePath')
    expect(options.qrMaxRetries).toBe(6)
    expect(options.takeoverOnConflict).toBe(false)
  })

  it('runs the live build, with no snapshot lookup, when no version is pinned', () => {
    const options = buildClientOptions(config(), 's', {})

    expect(options.webVersionCache).toEqual({ type: 'none' })
    expect(options).not.toHaveProperty('webVersion')
  })

  it('pins a version from the local snapshots, strict by default', () => {
    const options = buildClientOptions(
      config({ WWEB_VERSION: '2.3000.1', WWEB_CACHE_PATH: '/data/wwebjs_cache' }),
      's',
      {}
    )

    expect(options.webVersion).toBe('2.3000.1')
    expect(options.webVersionCache).toEqual({
      type: 'local',
      path: '/data/wwebjs_cache',
      strict: true
    })
  })

  it('pins a version from remote snapshots', () => {
    const options = buildClientOptions(
      config({
        WWEB_VERSION: '2.3000.1',
        WWEB_VERSION_CACHE_TYPE: 'remote',
        WWEB_VERSION_REMOTE_PATH: 'https://example.com/{version}.html',
        WWEB_VERSION_STRICT: 'false'
      }),
      's',
      {}
    )

    expect(options.webVersionCache).toEqual({
      type: 'remote',
      remotePath: 'https://example.com/{version}.html',
      strict: false
    })
  })

  it('passes the browser binary, the device names, ffmpeg and the pairing request on', () => {
    const options = buildClientOptions(
      config({
        PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium',
        DEVICE_NAME: 'Gateway',
        BROWSER_NAME: 'Chrome',
        FFMPEG_PATH: '/usr/bin/ffmpeg',
        TAKEOVER_ON_CONFLICT: 'true'
      }),
      's',
      { pairWithPhoneNumber: { phoneNumber: '5215500000001', showNotification: false } }
    )

    expect(options.puppeteer).toMatchObject({ executablePath: '/usr/bin/chromium' })
    expect(options).toMatchObject({
      deviceName: 'Gateway',
      browserName: 'Chrome',
      ffmpegPath: '/usr/bin/ffmpeg',
      takeoverOnConflict: true,
      pairWithPhoneNumber: { phoneNumber: '5215500000001', showNotification: false }
    })
  })

  it('splits the proxy credentials from the browser argument', () => {
    const options = buildClientOptions(
      config({ PROXY_URL: 'http://user:p%40ss@proxy.example:8080' }),
      's',
      {}
    )

    const launch = JSON.stringify(options.puppeteer)
    expect(launch).toContain('--proxy-server=http://proxy.example:8080')
    // The password reaches Chromium nowhere but through proxyAuthentication
    expect(launch).not.toMatch(/p%40ss|p@ss/)
    expect(options.proxyAuthentication).toEqual({ username: 'user', password: 'p@ss' })
  })

  it('refuses a session id LocalAuth would refuse', () => {
    expect(() => buildClientOptions(config(), 'bad id', {})).toThrow()
  })
})

describe('createWwebjsClientFactory', () => {
  it('makes an adapter without starting a browser', () => {
    const client = createWwebjsClientFactory(config())('support-line', {})

    expect(client).toBeInstanceOf(WwebjsAdapter)
  })
})

describe('events', () => {
  it('listens to every event the library defines, and nothing it does not', () => {
    const { client } = harness()
    const libraryEvents = [...new Set(Object.values(Events))]

    for (const name of libraryEvents) expect(client.listenerCount(name)).toBeGreaterThan(0)
    // The gateway names the 31 events of the library the same way (events.ts)
    const gatewayNames = (Object.keys(WA_EVENTS) as WaEventName[]).filter(
      name => !GATEWAY_ONLY_EVENTS.includes(name)
    )
    expect([...libraryEvents].sort()).toEqual([...gatewayNames].sort())
  })

  it('says what wwebjs saw on a LOGOUT, without the address, and ends the run as before', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    ready(h)
    Object.assign(h.client, { lastLoggedOut: true })

    h.client.emit('disconnected', 'LOGOUT')

    const text = warn.mock.calls.map(call => String(call[0])).join('\n')
    expect(text).toContain('LOGOUT')
    expect(text).toContain('flagStale=true')
    expect(text).toContain('postLogoutUrl=false')
    expect(lastEvent(h.events)).toEqual({ event: 'disconnected', data: { reason: 'LOGOUT' } })
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaDisconnectedError)
  })

  it('reports the logout address as a boolean and survives a page that cannot be read', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const logged = (): string => warn.mock.calls.map(call => String(call[0])).join('\n')

    const h = harness()
    Object.assign(h.client, {
      pupPage: { url: () => 'https://web.whatsapp.com/?post_logout=1&secret=abc' }
    })
    h.client.emit('disconnected', 'LOGOUT')
    expect(logged()).toContain('postLogoutUrl=true')
    expect(logged()).toContain('flagStale=false')
    expect(logged()).not.toContain('secret')
    expect(logged()).not.toContain('web.whatsapp.com')

    warn.mockClear()
    const broken = harness()
    Object.assign(broken.client, {
      pupPage: {
        url: () => {
          throw new Error('detached')
        }
      }
    })
    broken.client.emit('disconnected', 'LOGOUT')
    expect(logged()).toContain('reading the page failed')
    expect(lastEvent(broken.events)).toEqual({ event: 'disconnected', data: { reason: 'LOGOUT' } })
  })

  // F25 (H-LIVE-05): WhatsApp Web logs a session out on its own and says why in the address and the
  // console of its page; the gateway keeps the short token and a few fixed lines, nothing else
  describe('the reason of a logout WhatsApp Web decided', () => {
    const pageAt = (address: string): EventEmitter & { url: () => string } =>
      Object.assign(new EventEmitter(), { url: () => address })
    const consoleLine = (page: EventEmitter, text: string): void => {
      page.emit('console', { text: () => text })
    }
    const logged = (spy: { mock: { calls: unknown[][] } }): string =>
      spy.mock.calls.map(call => String(call[0])).join('\n')

    it('logs the reason token of the address, and never the address', () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const h = harness()
      Object.assign(h.client, {
        pupPage: pageAt('https://web.whatsapp.com/?post_logout=1&logout_reason=0&x=secret')
      })

      h.client.emit('disconnected', 'LOGOUT')

      expect(logged(warn)).toContain('logoutReason=0')
      expect(logged(warn)).not.toContain('secret')
      expect(logged(warn)).not.toContain('web.whatsapp.com')
    })

    it('keeps the reason for the manager to count, and none when there was none', () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const h = harness()
      expect(h.adapter.lastLogoutReason()).toBeUndefined()
      Object.assign(h.client, {
        pupPage: pageAt('https://web.whatsapp.com/?post_logout=1&logout_reason=3')
      })

      h.client.emit('disconnected', 'LOGOUT')
      expect(h.adapter.lastLogoutReason()).toBe('3')

      Object.assign(h.client, { pupPage: pageAt('https://web.whatsapp.com/?post_logout=1') })
      h.client.emit('disconnected', 'LOGOUT')
      expect(h.adapter.lastLogoutReason()).toBeUndefined()
    })

    it('leaves the reason out when it is not a short token', () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const h = harness()
      Object.assign(h.client, {
        pupPage: pageAt('https://web.whatsapp.com/?post_logout=1&logout_reason=15551234567%40c.us')
      })

      h.client.emit('disconnected', 'LOGOUT')

      expect(logged(warn)).toContain('postLogoutUrl=true')
      expect(logged(warn)).not.toContain('logoutReason')
      expect(logged(warn)).not.toContain('1555')
    })

    it('logs the lines of the page about a reload while the session is not ready, and no other', () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation()
      const h = harness()
      const page = pageAt('https://web.whatsapp.com/')
      Object.assign(h.client, { pupPage: page })
      h.client.emit('qr', 'x')

      consoleLine(page, '[reload] Updater.restart')
      consoleLine(page, 'storage initialization error, logging out')
      consoleLine(page, 'chat 15551234567 opened')

      expect(logged(debug)).toContain('[reload] Updater.restart')
      expect(logged(debug)).toContain('storage initialization error, logging out')
      expect(logged(debug)).not.toContain('chat')
    })

    it('masks numbers and cuts the length of what it logs', () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation()
      const h = harness()
      const page = pageAt('https://web.whatsapp.com/')
      Object.assign(h.client, { pupPage: page })
      h.client.emit('qr', 'x')

      consoleLine(page, `[reload] 15551234567@c.us ${'y'.repeat(400)}`)

      expect(logged(debug)).not.toContain('15551234567')
      expect(Math.max(...debug.mock.calls.map(call => String(call[0]).length))).toBeLessThan(260)
    })

    it('holds the lines of a running session and gives them back only when a logout follows', () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation()
      const h = harness()
      const page = pageAt('https://web.whatsapp.com/?post_logout=1')
      Object.assign(h.client, { pupPage: page })
      ready(h)

      consoleLine(page, '[reload] Updater.restart')
      expect(logged(debug)).not.toContain('Updater.restart')

      h.client.emit('disconnected', 'LOGOUT')

      expect(logged(debug)).toContain('[reload] Updater.restart')
    })

    it('stops after a fixed number of lines for a run that is not ready', () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation()
      const h = harness()
      const page = pageAt('https://web.whatsapp.com/')
      Object.assign(h.client, { pupPage: page })
      h.client.emit('qr', 'x')

      for (let i = 0; i < 200; i += 1) consoleLine(page, `[reload] attempt ${i}`)

      expect(debug.mock.calls.filter(call => String(call[0]).includes('[reload]'))).toHaveLength(50)
    })

    it('gives the budget of lines back when the session becomes ready again', () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation()
      const h = harness()
      const page = pageAt('https://web.whatsapp.com/')
      Object.assign(h.client, { pupPage: page })
      h.client.emit('qr', 'x')
      for (let i = 0; i < 80; i += 1) consoleLine(page, `[reload] first ${i}`)

      ready(h)
      h.client.emit('disconnected', 'NAVIGATION')
      for (let i = 0; i < 80; i += 1) consoleLine(page, `[reload] second ${i}`)

      expect(debug.mock.calls.filter(call => String(call[0]).includes('second'))).toHaveLength(50)
    })

    it('survives a console message that cannot be read', () => {
      const h = harness()
      const page = pageAt('https://web.whatsapp.com/')
      Object.assign(h.client, { pupPage: page })
      h.client.emit('qr', 'x')

      expect(() =>
        page.emit('console', {
          text: () => {
            throw new Error('detached')
          }
        })
      ).not.toThrow()
    })
  })

  it('maps what wwebjs emits to payloads that satisfy the event schemas', () => {
    const h = harness()
    const { client, events } = h
    const message = waMessage()
    const chat = waChat()

    client.emit('qr', '1@abc,def')
    client.emit('code', 'ABCD1234')
    client.emit('authenticated')
    client.emit('auth_failure', 'bad session')
    client.emit('ready')
    client.emit('loading_screen', 42, 'WhatsApp')
    client.emit('disconnected', 'LOGOUT')
    client.emit('change_state', 'CONNECTED')
    client.emit('change_battery', { battery: 80, plugged: true })
    client.emit('message', message)
    client.emit('message_create', message)
    client.emit('message_ack', message, 2)
    client.emit('message_edit', message, 'new', 'old')
    client.emit('message_revoke_everyone', message, undefined)
    client.emit('message_revoke_me', message)
    client.emit('message_ciphertext', message)
    client.emit('message_ciphertext_failed', message)
    client.emit('media_uploaded', message)
    client.emit('unread_count', chat)
    client.emit('chat_removed', chat)
    client.emit('chat_archived', chat, true, false)
    client.emit('contact_changed', message, 'a@c.us', 'b@c.us', true)
    client.emit('remote_session_saved')

    expect(events.map(event => event.event)).toEqual([
      'qr',
      'code',
      'authenticated',
      'auth_failure',
      'ready',
      'loading_screen',
      'disconnected',
      'change_state',
      'change_battery',
      'message',
      'message_create',
      'message_ack',
      'message_edit',
      'message_revoke_everyone',
      'message_revoke_me',
      'message_ciphertext',
      'message_ciphertext_failed',
      'media_uploaded',
      'unread_count',
      'chat_removed',
      'chat_archived',
      'contact_changed',
      'remote_session_saved'
    ])
    for (const event of events) {
      expect(() => WA_EVENTS[event.event].payload.parse(event.data)).not.toThrow()
    }
  })

  it('maps the group notifications, the reaction, the vote and the call as wwebjs really builds them', () => {
    const { client, events } = harness()
    const notification = {
      id: wid('n1'),
      author: 'a@c.us',
      body: '',
      chatId: 'g@g.us',
      recipientIds: [wid('b@c.us')],
      timestamp: 1,
      type: 'add'
    }

    for (const name of [
      'group_join',
      'group_leave',
      'group_update',
      'group_admin_changed',
      'group_membership_request'
    ]) {
      client.emit(name, notification)
    }
    client.emit('message_reaction', {
      id: wid('r1'),
      orphan: 0,
      timestamp: 1,
      reaction: '👍',
      read: false,
      msgId: wid('m1'),
      senderId: 'a@c.us'
    })
    client.emit('vote_update', {
      voter: wid('a@c.us'),
      selectedOptions: [{ localId: 1, name: 'Tacos' }],
      interractedAtTs: 99,
      parentMessage: { id: wid('poll1') }
    })
    client.emit('call', {
      id: 'c1',
      from: wid('a@c.us'),
      timestamp: 1,
      isVideo: false,
      isGroup: false,
      fromMe: false,
      canHandleLocally: false,
      webClientShouldHandle: false,
      participants: {}
    })

    expect(events).toHaveLength(8)
    for (const event of events) {
      expect(() => WA_EVENTS[event.event].payload.parse(event.data)).not.toThrow()
    }
    expect(events.find(event => event.event === 'group_join')?.data).toMatchObject({
      recipientIds: ['b@c.us']
    })
    expect(events.find(event => event.event === 'vote_update')?.data).toMatchObject({
      voter: 'a@c.us',
      selectedOptions: [{ id: 1, name: 'Tacos' }]
    })
  })

  it('turns the revoked message into null when wwebjs could not capture it', () => {
    const { client, events } = harness()

    client.emit('message_revoke_everyone', waMessage(), undefined)

    expect(lastEvent(events).data).toMatchObject({ revokedMessage: null })
  })

  it('keeps the sanitized raw data out of the event when INCLUDE_RAW is off', () => {
    const { client, events } = harness({ INCLUDE_RAW: 'false' })

    client.emit('message', waMessage({ rawData: { ctwaContext: { title: 'Ad' } } }))

    const data = lastEvent(events).data as { raw?: unknown; origin?: unknown }
    expect(data.raw).toBeUndefined()
    expect(data.origin).toMatchObject({ kind: 'click_to_whatsapp_ad', title: 'Ad' })
  })

  it('survives an event it cannot map and keeps delivering the next ones', () => {
    const { client, events } = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()

    expect(() => client.emit('message', { id: wid('broken'), body: 'secret text' })).not.toThrow()
    client.emit('qr', 'next')

    expect(events.map(event => event.event)).toEqual(['qr'])
    // The log says what failed, never what the message said
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('message event failed'))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret text')
  })

  it('tells the skipped listener which event it could not map', () => {
    const { client, adapter } = harness()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const skipped: string[] = []
    const stop = adapter.onSkipped(event => skipped.push(event))

    client.emit('message', { body: 'a message without an id' })
    stop()
    client.emit('message', { body: 'another one' })

    expect(skipped).toEqual(['message'])
  })

  it('isolates a skipped listener that throws from the others', () => {
    const { client, adapter } = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const seen: string[] = []
    adapter.onSkipped(() => {
      throw new Error('boom')
    })
    adapter.onSkipped(event => seen.push(event))

    expect(() => client.emit('message', { body: 'no id' })).not.toThrow()
    expect(() => client.emit('qr', undefined)).not.toThrow()

    expect(seen).toEqual(['message'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipped-event listener failed'))
  })

  it('isolates a listener that throws from the others', () => {
    const { client, adapter, events } = harness()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    adapter.onEvent(() => {
      throw new Error('boom')
    })

    expect(() => client.emit('qr', 'x')).not.toThrow()
    expect(events).toHaveLength(1)
  })

  it('stops delivering to a listener that unsubscribed', () => {
    const { client, adapter } = harness()
    const seen: ClientEvent[] = []
    const stop = adapter.onEvent(event => seen.push(event))

    client.emit('qr', 'a')
    stop()
    client.emit('qr', 'b')

    expect(seen).toHaveLength(1)
  })
})

describe('calls', () => {
  it('refuses a call before the session is ready, without touching the library', async () => {
    const { client, adapter } = harness()
    const getChats = stub(client, 'getChats')

    const error: unknown = await adapter.getChats().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(WaDisconnectedError)
    expect(error).toMatchObject({ operation: 'getChats', dispatched: false })
    expect(getChats).not.toHaveBeenCalled()
  })

  it('answers once the session is ready and refuses again after it disconnects', async () => {
    const h = harness()
    stub(h.client, 'getChats').mockResolvedValue([])
    ready(h)

    await expect(h.adapter.getChats()).resolves.toEqual([])

    h.client.emit('disconnected', 'NAVIGATION')
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaDisconnectedError)
  })

  it('lets the calls that bring a session back run before it is ready', async () => {
    const { client, adapter } = harness()
    stub(client, 'getState').mockResolvedValue(undefined)
    stub(client, 'getWWebVersion').mockResolvedValue('2.3000.1')
    const destroy = stub(client, 'destroy').mockResolvedValue(undefined)

    await expect(adapter.getState()).resolves.toBeNull()
    await expect(adapter.getWWebVersion()).resolves.toBe('2.3000.1')
    await expect(adapter.destroy()).resolves.toBeUndefined()
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('translates a dead page into WaDisconnectedError with the call in flight', async () => {
    const h = harness()
    stub(h.client, 'getChats').mockRejectedValue(
      new Error('Protocol error (Runtime.callFunctionOn): Target closed.')
    )
    ready(h)

    const error: unknown = await h.adapter.getChats().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(WaDisconnectedError)
    expect(error).toMatchObject({ dispatched: true })
  })

  it('abandons a call that hangs', async () => {
    const h = harness({ WA_CALL_TIMEOUT_MS: '20' })
    stub(h.client, 'getChatById').mockReturnValue(new Promise(() => undefined))
    ready(h)

    await expect(h.adapter.getChatById('c@c.us')).rejects.toBeInstanceOf(WaTimeoutError)
  })

  it('tells a mapper that fails from a library that fails, in the error and in the log', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const getChats = stub(h.client, 'getChats')
    ready(h)

    // A chat whose data the mapper cannot read (a listing leaves it out, see the listings below)
    stub(h.client, 'getChatById').mockResolvedValueOnce({ id: undefined })
    await expect(h.adapter.getChatById('x@c.us')).rejects.toBeInstanceOf(WaMappingError)
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^getChatById failed \[MAPPING\] \(TypeError\)/)
    )

    // A TypeError that comes out of the library itself is not a mapper of ours
    warn.mockClear()
    getChats.mockRejectedValueOnce(new TypeError('x is undefined'))
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaOperationError)
    expect(warn).toHaveBeenCalledWith('getChats failed [PAGE_ERROR] (TypeError): x is undefined')
  })

  // A listing of every chat meets the same odd message each time it is asked for
  it('says once in a while, not once a chat, that a message was left out', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    try {
      const h = harness()
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      ready(h)
      const odd = waChat({ lastMessage: waMessage({ from: undefined }) })
      stub(h.client, 'getChats').mockResolvedValue([odd, odd, odd])
      const leftOut = () =>
        warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('left out of'))

      await h.adapter.getChats()
      await h.adapter.getChats()
      expect(leftOut()).toHaveLength(1)

      jest.advanceTimersByTime(60_000)
      await h.adapter.getChats()
      expect(leftOut()).toHaveLength(2)
      expect(leftOut()[1]).toContain('(5 more since the last line)')

      // Another way of being odd is not hidden by the first one
      stub(h.client, 'getChats').mockResolvedValue([
        waChat({ lastMessage: waMessage({ links: [{ link: 5, isSuspicious: false }] }) })
      ])
      await h.adapter.getChats()
      expect(leftOut()).toHaveLength(3)
      expect(leftOut()[2]).toContain('links.0.link')
    } finally {
      jest.useRealTimers()
    }
  })

  it('logs the original cause of a failed send and of a failed createGroup, without ids', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    ready(h)

    stub(h.client, 'sendMessage').mockRejectedValueOnce(
      new Error('Data passed to getter must include an id property for 5215512345678@c.us')
    )
    await expect(
      h.adapter.sendMessage('c@c.us', { type: 'text', body: 'secret text' })
    ).rejects.toBeInstanceOf(WaOperationError)
    stub(h.client, 'createGroup').mockRejectedValueOnce(new Error('addParticipants failed'))
    await expect(h.adapter.createGroup('G', ['a@c.us'])).rejects.toBeInstanceOf(WaOperationError)

    expect(warn).toHaveBeenCalledWith(
      'sendMessage failed [PAGE_ERROR] (Error): Data passed to getter must include an id property for [id]'
    )
    expect(warn).toHaveBeenCalledWith(
      'createGroup failed [PAGE_ERROR] (Error): addParticipants failed'
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret text')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('5215512345678')
  })

  it('tells the drift listeners which function WhatsApp Web no longer has, and survives a listener that throws', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    ready(h)
    const seen: unknown[] = []
    h.adapter.onDrift(() => {
      throw new Error('listener bug')
    })
    const stop = h.adapter.onDrift(drift => seen.push(drift))

    stub(h.client, 'getChats').mockRejectedValueOnce(
      new Error(
        '[signature] WAWebContactStatusBridge.getStatus is not available in WhatsApp Web 2.3000.1'
      )
    )
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaOperationError)
    stub(h.client, 'getChats').mockRejectedValueOnce(new TypeError('x is undefined'))
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaOperationError)
    stop()
    stub(h.client, 'getChats').mockRejectedValueOnce(new Error('[signature] A.b is gone'))
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaOperationError)

    expect(seen).toEqual([{ kind: 'signature', target: 'WAWebContactStatusBridge.getStatus' }])
    expect(warn).toHaveBeenCalledWith('A drift listener failed (Error)')
  })

  it('tells the call listeners what each call took and how it failed, and survives a listener that throws', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    ready(h)
    const seen: { operation: string; seconds: number; failure?: string }[] = []
    h.adapter.onCall(() => {
      throw new Error('listener bug')
    })
    const stop = h.adapter.onCall(call => seen.push(call))

    stub(h.client, 'getChats').mockResolvedValueOnce([])
    await h.adapter.getChats()
    stub(h.client, 'getChats').mockRejectedValueOnce(new TypeError('x is undefined'))
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaOperationError)
    stop()
    stub(h.client, 'getChats').mockResolvedValueOnce([])
    await h.adapter.getChats()

    expect(seen.map(({ operation, failure }) => [operation, failure])).toEqual([
      ['getChats', undefined],
      ['getChats', 'PAGE_ERROR']
    ])
    for (const call of seen) expect(call.seconds).toBeGreaterThanOrEqual(0)
    expect(seen[0]).not.toHaveProperty('failure')
    expect(warn).toHaveBeenCalledWith('A call listener failed (Error)')
  })

  it('returns a sanitized reason when createGroup answers a text, and logs it', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    ready(h)
    stub(h.client, 'createGroup').mockResolvedValueOnce(
      'CreateGroupError: unknown (Bad 5215512345678@c.us, +52 55 1234 5678 in Secret Club)'
    )

    const result = await h.adapter.createGroup('Secret Club', ['5215512345678@c.us'])

    expect(typeof result).toBe('string')
    for (const leaked of ['5215512345678', '1234 5678', 'Secret Club']) {
      expect(result).not.toContain(leaked)
      expect(JSON.stringify(warn.mock.calls)).not.toContain(leaked)
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('createGroup'))
  })

  it('does not report a group action that happened as failed when the outcomes are odd', async () => {
    const h = harness()
    stub(h.client, 'getChatById').mockResolvedValue({
      ...waChat({ isGroup: true }),
      participants: [],
      addParticipants: jest
        .fn()
        .mockResolvedValue({ 'a@c.us': { code: '200', message: 'added' }, 'b@c.us': 'odd' })
    })
    stub(h.client, 'createGroup').mockResolvedValue({
      title: 'G',
      gid: { _serialized: 'g@g.us' },
      participants: { 'a@c.us': { statusCode: 200, isGroupCreator: 'no' } }
    })
    ready(h)

    // The action went through: the outcome is delivered with what is known, never a failure
    await expect(h.adapter.addParticipants('g@g.us', ['a@c.us'])).resolves.toEqual({
      'a@c.us': { message: 'added' },
      'b@c.us': {}
    })
    await expect(h.adapter.createGroup('G', ['a@c.us'])).resolves.toMatchObject({
      gid: 'g@g.us',
      participants: { 'a@c.us': { statusCode: 200 } }
    })
  })

  it('masks the text answers of addParticipants and createChannel too', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    stub(h.client, 'getChatById').mockResolvedValue({
      ...waChat({ isGroup: true }),
      participants: [],
      addParticipants: jest.fn().mockResolvedValue('cannot add 5215512345678@c.us')
    })
    stub(h.client, 'createChannel').mockResolvedValueOnce('bad channel Secret News, 5215512345678')
    ready(h)

    const added = await h.adapter.addParticipants('g@g.us', ['5215512345678@c.us'])
    const channel = await h.adapter.createChannel('secret news')

    for (const text of [added, channel, JSON.stringify(warn.mock.calls)]) {
      expect(text).not.toContain('5215512345678')
      expect(text).not.toMatch(/secret news/i)
    }
  })

  // WhatsApp took the message by the time the answer is mapped: it must read as an unknown outcome,
  // never as "not sent"
  it('reports a send whose result cannot be mapped as dispatched and unknown', async () => {
    const h = harness()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    stub(h.client, 'sendMessage').mockResolvedValue(waMessage({ id: undefined }))
    ready(h)

    const error: unknown = await h.adapter
      .sendMessage('c@c.us', { type: 'text', body: 'hola' })
      .catch((e: unknown) => e)

    // Nothing timed out: it is a mapping failure, which the send worker also reads as unknown
    expect(error).toBeInstanceOf(WaMappingError)
    expect(error).toMatchObject({ operation: 'sendMessage', details: { kind: 'mapping' } })
  })

  it.each([
    [
      'getPollVotes',
      'getPollVotes',
      [{ voter: undefined }],
      (a: WwebjsAdapter) => a.getPollVotes('m')
    ],
    [
      'getGroupMembershipRequests',
      'getGroupMembershipRequests',
      [{ id: undefined }],
      (a: WwebjsAdapter) => a.getGroupMembershipRequests('g@g.us')
    ]
  ] as const)(
    'maps the answer of %s inside the mapping wrapper',
    async (_name, method, data, call) => {
      const h = harness()
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      stub(h.client, method).mockResolvedValue(data)
      ready(h)

      await expect(call(h.adapter)).rejects.toBeInstanceOf(WaMappingError)
    }
  )

  it('answers null for a message that is not in the page', async () => {
    const h = harness()
    stub(h.client, 'getMessageById').mockResolvedValue(undefined)
    ready(h)

    await expect(h.adapter.getMessageById('x')).resolves.toBeNull()
    await expect(h.adapter.starMessage('x')).rejects.toBeInstanceOf(WaOperationError)
  })

  // H-LIVE-10: Message.getReactions answers undefined (not []) for a message nobody reacted to
  describe('the reactions of a message', () => {
    const reactionsOf = (value: unknown): Promise<unknown> => {
      const h = harness()
      stub(h.client, 'getMessageById').mockResolvedValue({
        getReactions: jest.fn().mockResolvedValue(value)
      })
      ready(h)
      return h.adapter.getMessageReactions('m1')
    }
    const reaction = {
      id: 'r1',
      aggregateEmoji: '\u{1F44D}',
      hasReactionByMe: false,
      senders: [
        {
          id: { _serialized: 'true_a@c.us_X_b@c.us' },
          msgId: { _serialized: 'true_a@c.us_X' },
          reaction: '\u{1F44D}',
          senderId: 'b@c.us',
          timestamp: 1,
          ack: 1,
          read: true,
          orphan: 0
        }
      ]
    }

    it.each([[undefined], [null], ['x'], [{}], [42]])(
      'answers an empty list when wwebjs hands over %j',
      async value => {
        await expect(reactionsOf(value)).resolves.toEqual([])
      }
    )

    it('maps the reactions there are', async () => {
      await expect(reactionsOf([reaction])).resolves.toMatchObject([
        { id: 'r1', senders: [{ senderId: 'b@c.us' }] }
      ])
    })

    it('leaves out an item it cannot map, says so without values, and keeps the rest', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()

      const answer = await reactionsOf([
        { id: 'odd', aggregateEmoji: 'SECRET-EMOJI', senders: undefined },
        null,
        reaction
      ])

      expect(answer).toMatchObject([{ id: 'r1' }])
      const logged = warn.mock.calls.map(call => String(call[0])).join('\n')
      expect(logged).toContain('getMessageReactions')
      expect(logged).toContain('left out 2 item(s)')
      expect(logged).not.toContain('SECRET-EMOJI')
      expect(logged).not.toContain('odd')
    })
  })

  it('answers null for the order or payment of a message that is neither (wwebjs answers undefined)', async () => {
    const h = harness()
    const message = {
      getOrder: jest.fn().mockResolvedValue(undefined),
      getPayment: jest.fn().mockResolvedValue(undefined)
    }
    stub(h.client, 'getMessageById').mockResolvedValue(message)
    ready(h)

    await expect(h.adapter.getMessageOrder('m1')).resolves.toBeNull()
    await expect(h.adapter.getMessagePayment('m1')).resolves.toBeNull()
  })

  it('answers null for media that is gone', async () => {
    const h = harness()
    const message = { downloadMedia: jest.fn().mockResolvedValue(undefined) }
    stub(h.client, 'getMessageById').mockResolvedValue(message)
    ready(h)

    await expect(h.adapter.downloadMedia('m1')).resolves.toBeNull()
  })

  it('maps downloaded media to the fields of the port', async () => {
    const h = harness()
    const media = new MessageMedia('image/png', 'AAAA', 'a.png', 3)
    const message = { downloadMedia: jest.fn().mockResolvedValue(media) }
    stub(h.client, 'getMessageById').mockResolvedValue(message)
    ready(h)

    await expect(h.adapter.downloadMedia('m1')).resolves.toEqual({
      mimetype: 'image/png',
      data: 'AAAA',
      filename: 'a.png',
      filesize: 3
    })
  })

  it('sends text with the options as given and answers a DTO', async () => {
    const h = harness()
    const send = stub(h.client, 'sendMessage').mockResolvedValue(waMessage({ fromMe: true }))
    ready(h)

    const dto = await h.adapter.sendMessage(
      '5215500000001@c.us',
      { type: 'text', body: 'Hola' },
      {
        linkPreview: false,
        quotedMessageId: 'q1'
      }
    )

    expect(send).toHaveBeenCalledWith('5215500000001@c.us', 'Hola', {
      linkPreview: false,
      quotedMessageId: 'q1'
    })
    expect(dto).toMatchObject({
      id: 'false_5215500000001@c.us_3EB0AAAA',
      chatId: '5215500000002@c.us'
    })
  })

  it('builds the wwebjs content for media, location and poll', async () => {
    const h = harness()
    const send = stub(h.client, 'sendMessage').mockResolvedValue(waMessage())
    ready(h)

    await h.adapter.sendMessage('c@c.us', {
      type: 'media',
      media: { mimetype: 'image/png', data: 'AAAA', filename: 'a.png' }
    })
    await h.adapter.sendMessage('c@c.us', { type: 'location', latitude: 19.4, longitude: -99.1 })
    await h.adapter.sendMessage('c@c.us', { type: 'poll', name: 'Lunch?', options: ['A', 'B'] })

    const contents = send.mock.calls.map((args: unknown[]) => args[1])
    expect(contents[0]).toBeInstanceOf(MessageMedia)
    expect(contents[0]).toMatchObject({ mimetype: 'image/png', data: 'AAAA', filename: 'a.png' })
    expect(contents[1]).toBeInstanceOf(Location)
    expect(contents[2]).toBeInstanceOf(Poll)
  })

  it('answers the participants of an added group member as WhatsApp sends them', async () => {
    const h = harness()
    const group = {
      ...waChat({ isGroup: true }),
      participants: [],
      addParticipants: jest
        .fn()
        .mockResolvedValue({ 'a@c.us': { code: 200, message: 'ok', isInviteV4Sent: false } })
    }
    stub(h.client, 'getChatById').mockResolvedValue(group)
    ready(h)

    await expect(h.adapter.addParticipants('g@g.us', ['a@c.us'])).resolves.toEqual({
      'a@c.us': { code: 200, message: 'ok', isInviteV4Sent: false }
    })
  })

  it('answers null for a user without statuses, which wwebjs builds without an id, and skips it in the list', async () => {
    const h = harness()
    const none = { totalCount: undefined, unreadCount: undefined, msgs: undefined }
    const some = {
      id: { _serialized: '5215500000001@c.us' },
      timestamp: 1,
      totalCount: 0,
      unreadCount: 0,
      msgs: []
    }
    stub(h.client, 'getBroadcastById').mockResolvedValueOnce(none).mockResolvedValueOnce(some)
    stub(h.client, 'getContactById').mockResolvedValue({
      getBroadcast: () => Promise.resolve(none)
    })
    stub(h.client, 'getBroadcasts').mockResolvedValue([none, some])
    ready(h)

    await expect(h.adapter.getBroadcastById('a@c.us')).resolves.toBeNull()
    await expect(h.adapter.getBroadcastById('5215500000001@c.us')).resolves.toMatchObject({
      id: '5215500000001@c.us'
    })
    await expect(h.adapter.getContactBroadcast('a@c.us')).resolves.toBeNull()
    await expect(h.adapter.getBroadcasts()).resolves.toEqual([
      { id: '5215500000001@c.us', timestamp: 1, totalCount: 0, unreadCount: 0, msgs: [] }
    ])
  })

  describe('a listing with one item that cannot be delivered', () => {
    const warnings = () => jest.spyOn(Logger.prototype, 'warn').mockImplementation()

    it('leaves out a chat the mapper cannot read and keeps the rest, logging field names only', async () => {
      const warn = warnings()
      const h = harness()
      stub(h.client, 'getChats').mockResolvedValue([
        waChat({ id: wid('5215500000001@c.us'), name: 'Secret Ana' }),
        { id: undefined },
        waChat({ id: wid('5215500000003@c.us'), unreadCount: 'many' })
      ])
      ready(h)

      const chats = await h.adapter.getChats()

      expect(chats.map(chat => chat.id)).toEqual(['5215500000001@c.us'])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 of 3'))
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Secret|5215500000/)
    })

    it('does the same for contacts, channels, labels and broadcasts', async () => {
      const warn = warnings()
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation()
      const h = harness()
      stub(h.client, 'getContacts').mockResolvedValue([
        { id: wid('1@c.us'), isBusiness: false },
        { id: undefined }
      ])
      stub(h.client, 'getChannels').mockResolvedValue([{ id: undefined }])
      stub(h.client, 'getLabels').mockResolvedValue([
        { id: '1', name: 'L', hexColor: '#fff' },
        { id: undefined, name: undefined }
      ])
      stub(h.client, 'getBroadcasts').mockResolvedValue([
        { id: wid('status@broadcast'), timestamp: 1, totalCount: 0, unreadCount: 0, msgs: [] },
        { id: {} }
      ])
      ready(h)

      expect(await h.adapter.getContacts()).toHaveLength(1)
      await expect(h.adapter.getChannels()).resolves.toEqual([])
      expect(await h.adapter.getLabels()).toHaveLength(1)
      expect(await h.adapter.getBroadcasts()).toHaveLength(1)
      for (const what of ['contacts', 'labels', 'broadcasts']) {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${what}: 1 of`))
      }
      // The only channel failing is every item of its listing: a broken mapper, said at error level
      expect(error).toHaveBeenCalledWith(expect.stringContaining('channels: every item'))
    })

    it('logs at error level when it leaves out every item, which is a broken mapper, not an odd item', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation()
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const h = harness()
      stub(h.client, 'getChats').mockResolvedValue([{ id: undefined }, { id: undefined }])
      ready(h)

      await expect(h.adapter.getChats()).resolves.toEqual([])
      expect(error).toHaveBeenCalledWith(expect.stringContaining('every item'))
    })

    it('leaves out one odd message of a message listing too', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation()
      const h = harness()
      stub(h.client, 'getChatById').mockResolvedValue({
        ...waChat(),
        fetchMessages: jest
          .fn()
          .mockResolvedValue([{ id: wid('x'), from: undefined, fromMe: false }])
      })
      ready(h)

      await expect(h.adapter.fetchMessages('a@c.us')).resolves.toEqual([])
    })

    it('does not hide a failure of the library behind an empty listing', async () => {
      const h = harness()
      stub(h.client, 'getChats').mockRejectedValue(new Error('page closed'))
      ready(h)

      await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaOperationError)
    })
  })

  it('answers a chat the page does not have as not found, in the chat operations and the group ones', async () => {
    const h = harness()
    stub(h.client, 'getChatById').mockResolvedValue(undefined)
    ready(h)

    await expect(h.adapter.getChatById('x@c.us')).rejects.toBeInstanceOf(WaChatNotFoundError)
    await expect(h.adapter.sendChatState('x@c.us', 'typing')).rejects.toBeInstanceOf(
      WaChatNotFoundError
    )
    await expect(h.adapter.fetchMessages('x@c.us')).rejects.toBeInstanceOf(WaChatNotFoundError)
    await expect(h.adapter.clearChatMessages('x@c.us')).rejects.toBeInstanceOf(WaChatNotFoundError)
    await expect(h.adapter.deleteChat('x@c.us')).rejects.toBeInstanceOf(WaChatNotFoundError)
    await expect(h.adapter.setGroupSubject('x@g.us', 'x')).rejects.toBeInstanceOf(
      WaChatNotFoundError
    )
  })

  it('refuses a group call on a chat that is not a group', async () => {
    const h = harness()
    stub(h.client, 'getChatById').mockResolvedValue(waChat())
    ready(h)

    await expect(h.adapter.setGroupSubject('5215500000001@c.us', 'x')).rejects.toBeInstanceOf(
      WaOperationError
    )
  })

  it('sanitizes the invite info instead of handing a wwebjs object out', async () => {
    const h = harness()
    const info: Record<string, unknown> = {
      id: wid('g@g.us'),
      subject: 'Team',
      fn: () => undefined
    }
    info['self'] = info
    stub(h.client, 'getInviteInfo').mockResolvedValue(info)
    ready(h)

    const result = await h.adapter.getInviteInfo('code')

    expect(result).toEqual({ id: { _serialized: 'g@g.us' }, subject: 'Team', self: '[circular]' })
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  it('rejects a call it never saw, and rejects one it did through the wwebjs object', async () => {
    const h = harness()
    ready(h)
    const reject = jest.fn().mockResolvedValue(undefined)
    h.client.emit('call', {
      id: 'c1',
      timestamp: 1,
      isVideo: false,
      isGroup: false,
      fromMe: false,
      canHandleLocally: false,
      webClientShouldHandle: false,
      reject
    })

    await expect(h.adapter.rejectCall('nope')).resolves.toBe('not_held')
    await expect(h.adapter.rejectCall('c1')).resolves.toBe('unconfirmed')
    expect(reject).toHaveBeenCalledTimes(1)
    await expect(h.adapter.rejectCall('c1')).resolves.toBe('not_held')
  })

  it('keeps the six fields of a customer note and answers null when there is none', async () => {
    const h = harness()
    ready(h)
    const get = stub(h.client, 'getCustomerNote')
    get.mockResolvedValueOnce({
      id: 'n1',
      chatId: '5215500000001@c.us',
      content: 'Call after 6 pm',
      type: 'unstructured',
      createdAt: 1,
      modifiedAt: 2,
      chatJid: 'internal',
      extra: { deep: true }
    })
    get.mockResolvedValueOnce(null)

    await expect(h.adapter.getCustomerNote('5215500000001@c.us')).resolves.toEqual({
      id: 'n1',
      chatId: '5215500000001@c.us',
      content: 'Call after 6 pm',
      type: 'unstructured',
      createdAt: 1,
      modifiedAt: 2
    })
    await expect(h.adapter.getCustomerNote('5215500000001@c.us')).resolves.toBeNull()
  })

  it('answers the client info only once WhatsApp Web gave it', async () => {
    const h = harness()
    ready(h)

    await expect(h.adapter.getClientInfo()).rejects.toBeInstanceOf(WaDisconnectedError)

    Object.assign(h.client, {
      info: {
        wid: wid('5215500000001@c.us'),
        me: wid('5215500000001@c.us'),
        platform: 'android',
        pushname: 'Ana'
      }
    })
    await expect(h.adapter.getClientInfo()).resolves.toEqual({
      wid: '5215500000001@c.us',
      me: '5215500000001@c.us',
      platform: 'android',
      pushname: 'Ana'
    })
  })
})

describe('browser failures', () => {
  // The part of a Puppeteer browser/page the adapter listens to
  const fake = (): EventEmitter => new EventEmitter()

  function withBrowser(h: Harness): { browser: EventEmitter; page: EventEmitter } {
    const browser = fake()
    const page = fake()
    Object.assign(h.client, { pupBrowser: browser, pupPage: page })
    return { browser, page }
  }

  const errors = (events: ClientEvent[]) => events.filter(event => event.event === 'session_error')

  it('reports a browser that disconnected once, with a code the manager can act on', () => {
    const h = harness()
    const { browser, page } = withBrowser(h)
    h.client.emit('qr', 'x')

    browser.emit('disconnected')
    page.emit('close')

    expect(errors(h.events)).toEqual([
      {
        event: 'session_error',
        data: { code: 'BROWSER_DISCONNECTED', message: 'The browser disconnected' }
      }
    ])
  })

  it('reports a crashed page and refuses calls afterwards', async () => {
    const h = harness()
    const { page } = withBrowser(h)
    ready(h)

    page.emit('error', new Error('Page crashed!'))

    expect(errors(h.events)).toMatchObject([{ data: { code: 'PAGE_CRASHED' } }])
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaDisconnectedError)
  })

  it('does not report the browser that the adapter closed itself', async () => {
    const h = harness()
    const { browser } = withBrowser(h)
    stub(h.client, 'destroy').mockResolvedValue(undefined)
    h.client.emit('qr', 'x')

    await h.adapter.destroy()
    browser.emit('disconnected')

    expect(errors(h.events)).toHaveLength(0)
  })

  it('does not report the browser that closes after a disconnect event', () => {
    const h = harness()
    const { browser } = withBrowser(h)
    h.client.emit('qr', 'x')

    h.client.emit('disconnected', 'Max qrcode retries reached')
    browser.emit('disconnected')

    expect(errors(h.events)).toHaveLength(0)
  })

  it('watches each browser once', () => {
    const h = harness()
    const { browser } = withBrowser(h)

    h.client.emit('qr', 'a')
    h.client.emit('qr', 'b')
    h.client.emit('loading_screen', 1, 'x')

    expect(browser.listenerCount('disconnected')).toBe(1)
  })
})

describe('values of the events', () => {
  it('carries the right value in each field', () => {
    const { client, events } = harness()
    const message = waMessage()

    client.emit('message_ack', message, 3)
    client.emit('message_edit', message, 'new text', 'old text')
    client.emit('contact_changed', message, 'old@c.us', 'new@c.us', true)
    client.emit('loading_screen', 42, 'WhatsApp')
    client.emit('change_state', 'CONFLICT')
    client.emit('chat_archived', waChat(), true, false)

    expect(events.map(event => event.data)).toMatchObject([
      { ack: 3 },
      { newBody: 'new text', prevBody: 'old text' },
      { oldId: 'old@c.us', newId: 'new@c.us', isContact: true },
      { percent: '42', message: 'WhatsApp' },
      { state: 'CONFLICT' },
      { currState: true, prevState: false }
    ])
  })

  it('caps the text of an auth failure, which is the library’s and not ours', () => {
    const { client, events } = harness()

    client.emit('auth_failure', 'x'.repeat(5000))

    expect((lastEvent(events).data as { message: string }).message).toHaveLength(200)
  })
})

describe('session ending', () => {
  const errors = (events: ClientEvent[]) => events.filter(event => event.event === 'session_error')

  function withBrowser(h: Harness): { browser: EventEmitter; page: EventEmitter } {
    const browser = new EventEmitter()
    const page = new EventEmitter()
    Object.assign(h.client, { pupBrowser: browser, pupPage: page })
    return { browser, page }
  }

  it('does not report the browser that closes after a logout', async () => {
    const h = harness()
    const { browser } = withBrowser(h)
    stub(h.client, 'logout').mockResolvedValue(undefined)
    ready(h)

    await h.adapter.logout()
    browser.emit('disconnected')

    expect(errors(h.events)).toHaveLength(0)
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaDisconnectedError)
  })

  it('does not report the browser wwebjs closes after an auth failure', () => {
    const h = harness()
    const { browser } = withBrowser(h)
    h.client.emit('qr', 'x')

    h.client.emit('auth_failure', 'bad session')
    browser.emit('disconnected')

    expect(errors(h.events)).toHaveLength(0)
  })

  it('reports a second failure after the session became ready again', () => {
    const h = harness()
    const { browser, page } = withBrowser(h)
    h.client.emit('qr', 'x')
    browser.emit('disconnected')

    ready(h)
    page.emit('error', new Error('crash'))

    expect(errors(h.events).map(event => event.data)).toMatchObject([
      { code: 'BROWSER_DISCONNECTED' },
      { code: 'PAGE_CRASHED' }
    ])
  })

  it('reports a page that closed on its own, and refuses calls after a browser failure', async () => {
    const h = harness()
    const { browser, page } = withBrowser(h)
    h.client.emit('qr', 'x')
    ready(h)

    page.emit('close')
    expect(errors(h.events)).toMatchObject([{ data: { code: 'PAGE_CLOSED' } }])
    await expect(h.adapter.getChats()).rejects.toBeInstanceOf(WaDisconnectedError)

    const other = harness()
    const { browser: otherBrowser } = withBrowser(other)
    other.client.emit('qr', 'x')
    ready(other)
    otherBrowser.emit('disconnected')
    await expect(other.adapter.getChats()).rejects.toBeInstanceOf(WaDisconnectedError)
    expect(browser.listenerCount('disconnected')).toBe(1)
  })

  describe('the saved login and the profile lock', () => {
    let dataPath = ''
    beforeEach(() => {
      dataPath = mkdtempSync(join(tmpdir(), 'wwebjs-adapter-'))
    })
    afterEach(() => {
      rmSync(dataPath, { recursive: true, force: true })
    })

    it('deletes the login of its own session and nothing else', async () => {
      const h = harness({ WWEBJS_DATA_PATH: dataPath }, releaseProfileLock)
      const own = join(dataPath, 'session-support-line')
      const other = join(dataPath, 'session-other')
      for (const dir of [own, other]) mkdirSync(join(dir, 'Default'), { recursive: true })
      writeFileSync(join(own, 'Default', 'Cookies'), 'x')

      await h.adapter.discardAuth()
      await h.adapter.discardAuth() // nothing left is not an error

      expect(existsSync(own)).toBe(false)
      expect(existsSync(other)).toBe(true)
    })

    it('clears the lock of a browser that is gone before it starts', async () => {
      const h = harness({ WWEBJS_DATA_PATH: dataPath }, releaseProfileLock)
      const dir = join(dataPath, 'session-support-line')
      mkdirSync(dir, { recursive: true })
      // pid 2^22 is above the default limit of Linux and macOS: no such process
      symlinkSync(`${hostname()}-4194304`, join(dir, 'SingletonLock'))
      stub(h.client, 'initialize').mockResolvedValue(undefined)

      await h.adapter.initialize()

      expect(() => symlinkSync('x', join(dir, 'SingletonLock'))).not.toThrow()
    })

    it('does not start a browser when a destroy came while the lock was being cleared', async () => {
      let release: () => void = () => undefined
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      const h = harness({ WWEBJS_DATA_PATH: dataPath }, async () => {
        await gate
        return 'free'
      })
      const initialize = stub(h.client, 'initialize').mockResolvedValue(undefined)
      stub(h.client, 'destroy').mockResolvedValue(undefined)

      const starting = h.adapter.initialize().catch((e: unknown) => e)
      await h.adapter.destroy()
      release()

      expect(await starting).toBeInstanceOf(WaDisconnectedError)
      expect(initialize).not.toHaveBeenCalled()
    })

    it('stops the start when a live browser of this profile is still running under this process', async () => {
      const h = harness({ WWEBJS_DATA_PATH: dataPath }, releaseProfileLock)
      const dir = join(dataPath, 'session-support-line')
      mkdirSync(dir, { recursive: true })
      // A live child of this process whose command line names the profile, as Chromium's does
      const browser = spawn(
        process.execPath,
        [
          '-e',
          "console.log('up'); setTimeout(() => undefined, 30000)",
          '--',
          `--user-data-dir=${dir}`
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] }
      )
      try {
        // Until the child has started, `ps` still shows the command line of the process it forked from
        await new Promise(resolve => browser.stdout.once('data', resolve))
        symlinkSync(`${hostname()}-${browser.pid}`, join(dir, 'SingletonLock'))
        const initialize = stub(h.client, 'initialize').mockResolvedValue(undefined)

        await expect(h.adapter.initialize()).rejects.toBeInstanceOf(WaProfileLockedError)
        expect(initialize).not.toHaveBeenCalled()
        // Not ours to close: it is still running
        expect(() => process.kill(browser.pid ?? 0, 0)).not.toThrow()
      } finally {
        browser.kill('SIGKILL')
      }
    })
  })

  it('attaches to the browser that initialize created', async () => {
    const h = harness()
    const browser = new EventEmitter()
    stub(h.client, 'initialize').mockImplementation(() => {
      Object.assign(h.client, { pupBrowser: browser, pupPage: new EventEmitter() })
      return Promise.resolve(undefined)
    })

    await h.adapter.initialize()
    browser.emit('disconnected')

    expect(errors(h.events)).toHaveLength(1)
  })

  it('kills a browser that destroy could not close, and the one a late initialize launches', async () => {
    const h = harness({ WA_CALL_TIMEOUT_MS: '20' })
    const kill = jest.fn()
    Object.assign(h.client, {
      pupBrowser: Object.assign(new EventEmitter(), { process: () => ({ kill }) })
    })
    stub(h.client, 'destroy').mockReturnValue(new Promise(() => undefined))
    let finishLaunch: () => void = () => undefined
    stub(h.client, 'initialize').mockReturnValue(
      new Promise<void>(resolve => {
        finishLaunch = () => resolve()
      })
    )
    const initializing = h.adapter.initialize().catch((e: unknown) => e)
    // let initialize register, then abandon it at its deadline by destroying the session
    await new Promise(resolve => setImmediate(resolve))

    await expect(h.adapter.destroy()).rejects.toBeInstanceOf(WaTimeoutError)
    expect(kill).toHaveBeenCalledWith('SIGKILL')

    finishLaunch()
    await initializing
    await new Promise(resolve => setImmediate(resolve))
    expect(kill).toHaveBeenCalledTimes(2)
  })
})

describe('deadlines', () => {
  it('gives the calls that send or scale with their input more time than a query', async () => {
    jest.useFakeTimers()
    try {
      const h = harness({ WA_CALL_TIMEOUT_MS: '1000' })
      stub(h.client, 'sendMessage').mockReturnValue(new Promise(() => undefined))
      stub(h.client, 'getChatById').mockReturnValue(new Promise(() => undefined))
      ready(h)

      const send = h.adapter
        .sendMessage('c@c.us', { type: 'text', body: 'x' })
        .catch((e: unknown) => e)
      const query = h.adapter.getChatById('c@c.us').catch((e: unknown) => e)

      await jest.advanceTimersByTimeAsync(1500)
      // The query is over; the send is still waiting
      expect(await query).toBeInstanceOf(WaTimeoutError)
      let sendSettled = false
      void send.then(() => {
        sendSettled = true
      })
      await jest.advanceTimersByTimeAsync(0)
      expect(sendSettled).toBe(false)

      await jest.advanceTimersByTimeAsync(180_000)
      const error = await send
      expect(error).toBeInstanceOf(WaTimeoutError)
      // A send that timed out is an unknown outcome: it must say it was dispatched
      expect(error).toMatchObject({ operation: 'sendMessage', dispatched: true })
    } finally {
      jest.useRealTimers()
    }
  })

  it('abandons an initialize that hangs and translates one that throws a string', async () => {
    jest.useFakeTimers()
    try {
      const hung = harness()
      stub(hung.client, 'initialize').mockReturnValue(new Promise(() => undefined))
      const hang = hung.adapter.initialize().catch((e: unknown) => e)
      await jest.advanceTimersByTimeAsync(180_000)
      expect(await hang).toBeInstanceOf(WaTimeoutError)
    } finally {
      jest.useRealTimers()
    }

    const thrown = harness()
    // wwebjs throws the string 'auth timeout'
    stub(thrown.client, 'initialize').mockImplementation(() =>
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- wwebjs throws strings
      Promise.reject('auth timeout')
    )
    await expect(thrown.adapter.initialize()).rejects.toBeInstanceOf(WaOperationError)
  })

  describe('the call hook', () => {
    const withPage = (h: Harness, answer: () => Promise<unknown>): jest.Mock => {
      const evaluate = jest.fn((_expression: string) => answer())
      Object.assign(h.client, { pupPage: { evaluate, on: jest.fn() } })
      return evaluate
    }

    it('asks the page the one fixed question and answers what it says', async () => {
      const h = harness()
      const evaluate = withPage(h, () => Promise.resolve(true))
      ready(h)

      await expect(h.adapter.hasCallHook()).resolves.toBe(true)
      expect(evaluate).toHaveBeenCalledWith(CALL_HOOK_PROBE)

      withPage(h, () => Promise.resolve(false))
      await expect(h.adapter.hasCallHook()).resolves.toBe(false)
    })

    it('fails, rather than reporting a missing hook, when the page cannot tell', async () => {
      const h = harness()
      withPage(h, () => Promise.resolve(null))
      ready(h)

      await expect(h.adapter.hasCallHook()).rejects.toBeInstanceOf(WaOperationError)
    })

    it('fails when there is no page', async () => {
      const h = harness()
      Object.assign(h.client, { pupPage: undefined })
      ready(h)

      await expect(h.adapter.hasCallHook()).rejects.toBeInstanceOf(WaOperationError)
    })

    it('is not asked before the session is ready', async () => {
      const h = harness()
      const evaluate = withPage(h, () => Promise.resolve(true))

      await expect(h.adapter.hasCallHook()).rejects.toBeInstanceOf(WaDisconnectedError)
      expect(evaluate).not.toHaveBeenCalled()
    })
  })

  describe('a saved login that never connects', () => {
    const evaluates = new Map<unknown, jest.Mock>()
    const waitTimeout = (): Error =>
      Object.assign(new Error('Waiting failed: 30000ms exceeded'), { name: 'TimeoutError' })

    // The page answers the one expression the adapter asks: is the build number of WhatsApp Web defined
    const withPage = (h: ReturnType<typeof harness>, loaded: boolean, fails = false): void => {
      const evaluate = jest.fn((_expression: string) =>
        fails ? Promise.reject(new Error('Target closed')) : Promise.resolve(loaded)
      )
      Object.assign(h.client, { pupPage: { evaluate, on: jest.fn() } })
      evaluates.set(h, evaluate)
    }

    it('says so when the wait timed out and WhatsApp Web itself had loaded', async () => {
      const h = harness()
      withPage(h, true)
      stub(h.client, 'initialize').mockRejectedValue(waitTimeout())

      await expect(h.adapter.initialize()).rejects.toBeInstanceOf(WaAuthStalledError)
      // It asked only whether the build number of WhatsApp Web is defined
      expect(evaluates.get(h)).toHaveBeenCalledTimes(1)
      expect((evaluates.get(h)?.mock.calls[0] as unknown[] | undefined)?.[0]).toBe(
        'window.Debug?.VERSION !== undefined'
      )
    })

    it('stays a plain failure when the page does not answer in time', async () => {
      jest.useFakeTimers()
      try {
        const h = harness()
        const hang = jest.fn(() => new Promise(() => undefined))
        Object.assign(h.client, { pupPage: { evaluate: hang, on: jest.fn() } })
        stub(h.client, 'initialize').mockRejectedValue(waitTimeout())
        const result = h.adapter.initialize().catch((e: unknown) => e)
        await jest.advanceTimersByTimeAsync(6000)
        const error = await result
        expect(error).toBeInstanceOf(WaOperationError)
        expect(error).not.toBeInstanceOf(WaAuthStalledError)
      } finally {
        jest.useRealTimers()
      }
    })

    it('does not look at the page for a timeout that is not the wait of initialize', async () => {
      const h = harness()
      withPage(h, true)
      const navigation = Object.assign(new Error('Navigation timeout of 30000 ms exceeded'), {
        name: 'TimeoutError'
      })
      stub(h.client, 'initialize').mockRejectedValue(navigation)

      await expect(h.adapter.initialize()).rejects.not.toBeInstanceOf(WaAuthStalledError)
      expect(evaluates.get(h)).not.toHaveBeenCalled()
    })

    it('stays a plain failure when WhatsApp Web never loaded (network, build)', async () => {
      const h = harness()
      withPage(h, false)
      stub(h.client, 'initialize').mockRejectedValue(waitTimeout())

      const error: unknown = await h.adapter.initialize().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(WaOperationError)
      expect(error).not.toBeInstanceOf(WaAuthStalledError)
    })

    it('stays a plain failure when there is no page or the page does not answer', async () => {
      const noPage = harness()
      stub(noPage.client, 'initialize').mockRejectedValue(waitTimeout())
      await expect(noPage.adapter.initialize()).rejects.not.toBeInstanceOf(WaAuthStalledError)

      const dead = harness()
      withPage(dead, true, true)
      stub(dead.client, 'initialize').mockRejectedValue(waitTimeout())
      await expect(dead.adapter.initialize()).rejects.not.toBeInstanceOf(WaAuthStalledError)
    })

    it('does not read any other failure of initialize as a stalled login', async () => {
      const h = harness()
      withPage(h, true)
      stub(h.client, 'initialize').mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'))

      await expect(h.adapter.initialize()).rejects.not.toBeInstanceOf(WaAuthStalledError)
    })
  })
})

describe('sending', () => {
  it('reads a library failure marked as after the dispatch as an unknown outcome and warns', async () => {
    const h = harness()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const marked = Object.assign(
      new Error('sent, result not built', { cause: new TypeError('x') }),
      {
        afterDispatch: true
      }
    )
    stub(h.client, 'sendMessage').mockRejectedValue(marked)
    ready(h)

    const error: unknown = await h.adapter
      .sendMessage('c@c.us', { type: 'text', body: 'x' })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(WaMappingError)
    expect(error).toMatchObject({ operation: 'sendMessage', details: { kind: 'mapping' } })
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('sendMessage failed [AFTER_DISPATCH]')
    )
  })

  it('reads a send that answers nothing as an unknown outcome, not as a clean result', async () => {
    const h = harness()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    stub(h.client, 'sendMessage').mockResolvedValue(undefined)
    ready(h)

    const error: unknown = await h.adapter
      .sendMessage('c@c.us', { type: 'text', body: 'x' })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(WaMappingError)
  })

  // The patched Client.sendMessage answers null when nothing was sent; Channel.sendMessage and
  // Message.reply return it unchanged, so all three paths must read it as a definite failure
  it.each([
    [
      'sendMessage',
      (h: Harness): Promise<unknown> => {
        stub(h.client, 'sendMessage').mockResolvedValue(null)
        return h.adapter.sendMessage('c@c.us', { type: 'text', body: 'x' })
      }
    ],
    [
      'sendChannelMessage',
      (h: Harness): Promise<unknown> => {
        const channel = {
          ...waChat(),
          isChannel: true,
          sendMessage: jest.fn().mockResolvedValue(null)
        }
        stub(h.client, 'getChatById').mockResolvedValue(channel)
        return h.adapter.sendChannelMessage('n@newsletter', { type: 'text', body: 'x' })
      }
    ],
    [
      'replyToMessage',
      (h: Harness): Promise<unknown> => {
        stub(h.client, 'getMessageById').mockResolvedValue({
          reply: jest.fn().mockResolvedValue(null)
        })
        return h.adapter.replyToMessage('m1', { type: 'text', body: 'x' })
      }
    ]
  ])(
    'reports nothing sent by %s as a definite failure, not an unknown outcome',
    async (operation, run) => {
      const h = harness()
      ready(h)

      const error: unknown = await run(h).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(WaOperationError)
      expect(error).not.toBeInstanceOf(WaMappingError)
      expect(error).toMatchObject({ code: 'WHATSAPP_ERROR', operation })
    }
  )

  it('delivers a sent message whose answer names no chat, under the chat it was sent to', async () => {
    const h = harness()
    stub(h.client, 'sendMessage').mockResolvedValue({
      id: wid('true_c@c.us_3EB0'),
      fromMe: true,
      body: 'x',
      type: 'chat',
      timestamp: 1_792_000_000
    })
    ready(h)

    await expect(
      h.adapter.sendMessage('c@c.us', { type: 'text', body: 'x' })
    ).resolves.toMatchObject({ chatId: 'c@c.us' })
  })

  it('reports a send whose result cannot be read as an unknown outcome, never as not sent', async () => {
    const h = harness()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    stub(h.client, 'sendMessage').mockResolvedValue({ id: undefined })
    ready(h)

    const error: unknown = await h.adapter
      .sendMessage('c@c.us', { type: 'text', body: 'x' })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(WaMappingError)
    expect(error).not.toBeInstanceOf(WaTimeoutError)
  })

  it('reports a send that died with the page as dispatched', async () => {
    const h = harness()
    stub(h.client, 'sendMessage').mockRejectedValue(new Error('Target closed'))
    ready(h)

    await expect(
      h.adapter.sendMessage('c@c.us', { type: 'text', body: 'x' })
    ).rejects.toMatchObject({
      dispatched: true
    })
  })

  it('sends without options, and builds contacts and event content', async () => {
    const h = harness()
    const send = stub(h.client, 'sendMessage').mockResolvedValue(waMessage())
    const contact = { id: wid('p@c.us') }
    const getContact = stub(h.client, 'getContactById').mockResolvedValue(contact)
    ready(h)

    await h.adapter.sendMessage('c@c.us', { type: 'text', body: 'x' })
    await h.adapter.sendMessage('c@c.us', { type: 'contacts', contactIds: ['p@c.us', 'q@c.us'] })
    await h.adapter.sendMessage('c@c.us', {
      type: 'event',
      name: 'Party',
      startTime: new Date('2026-12-01T10:00:00Z')
    })

    expect(send.mock.calls[0]?.[2]).toEqual({})
    expect(getContact).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]?.[1]).toEqual([contact, contact])
    expect(send.mock.calls[2]?.[1]).toMatchObject({ name: 'Party' })
  })

  // A real poll and a real event came back from WhatsApp without these flags, and the response
  // schema of the send routes turned the successful send into a 500
  it('answers a send whose message lacks the flags WhatsApp omits with a valid DTO', async () => {
    const h = harness()
    stub(h.client, 'sendMessage').mockResolvedValue(
      waMessage({ broadcast: undefined, isEphemeral: undefined, isForwarded: undefined })
    )
    ready(h)

    const sent = await h.adapter.sendMessage('c@c.us', {
      type: 'poll',
      name: 'q',
      options: ['a', 'b']
    })

    expect(MessageDto.parse(sent)).toEqual(sent)
    expect(sent).toMatchObject({ broadcast: false, isEphemeral: false, isForwarded: false })
  })

  // The library builds a call link whenever `callType` is not 'none' and WhatsApp Web no longer has
  // the module for it, so an event without a call must say 'none' explicitly
  it('asks for no call link when the event has no call type', async () => {
    const h = harness()
    const send = stub(h.client, 'sendMessage').mockResolvedValue(waMessage())
    ready(h)
    const base = {
      type: 'event',
      name: 'Party',
      startTime: new Date('2026-12-01T10:00:00Z')
    } as const

    await h.adapter.sendMessage('c@c.us', base)
    await h.adapter.sendMessage('c@c.us', { ...base, callType: 'video' })

    expect(send.mock.calls[0]?.[1]).toMatchObject({
      eventSendOptions: { callType: 'none' }
    })
    expect(send.mock.calls[1]?.[1]).toMatchObject({
      eventSendOptions: { callType: 'video' }
    })
  })

  it('sends to a channel, as text or media, and refuses a chat that is not a channel', async () => {
    const h = harness()
    const sendMessage = jest.fn<Promise<Message>, unknown[]>().mockResolvedValue(waMessage())
    const channel = { ...waChat(), isChannel: true, sendMessage }
    const getChat = stub(h.client, 'getChatById').mockResolvedValue(channel)
    ready(h)

    await h.adapter.sendChannelMessage(
      'n@newsletter',
      { type: 'text', body: 'hi' },
      { caption: 'c' }
    )
    await h.adapter.sendChannelMessage('n@newsletter', {
      type: 'media',
      media: { mimetype: 'image/png', data: 'AAAA' }
    })
    expect(sendMessage.mock.calls[0]).toEqual(['hi', { caption: 'c' }])
    expect(sendMessage.mock.calls[1]?.[0]).toBeInstanceOf(MessageMedia)

    getChat.mockResolvedValue(waChat())
    await expect(
      h.adapter.sendChannelMessage('x@c.us', { type: 'text', body: 'hi' })
    ).rejects.toBeInstanceOf(WaOperationError)
  })

  it('replies, forwards and edits through the message', async () => {
    const h = harness()
    const message = {
      reply: jest.fn().mockResolvedValue(waMessage()),
      forward: jest.fn().mockResolvedValue(undefined),
      edit: jest.fn().mockResolvedValue(waMessage()),
      editScheduledEvent: jest.fn().mockResolvedValue(null)
    }
    stub(h.client, 'getMessageById').mockResolvedValue(message)
    ready(h)

    await h.adapter.replyToMessage('m1', { type: 'text', body: 'r' }, 'chat@c.us', {
      linkPreview: false
    })
    await h.adapter.forwardMessage('m1', 'other@c.us')
    await h.adapter.editMessage('m1', { type: 'text', body: 'edited' }, { linkPreview: true })
    const edited = await h.adapter.editScheduledEvent('m1', {
      type: 'event',
      name: 'Party',
      startTime: new Date('2026-12-01T10:00:00Z')
    })

    expect(message.reply).toHaveBeenCalledWith('r', 'chat@c.us', { linkPreview: false })
    expect(message.forward).toHaveBeenCalledWith('other@c.us')
    expect(message.edit).toHaveBeenCalledWith('edited', { linkPreview: true })
    expect(edited).toBeNull()
  })
})

describe('boundaries', () => {
  it('delivers a bad participants answer without its odd fields and never echoes them', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const h = harness()
    const addParticipants = jest
      .fn()
      .mockResolvedValueOnce({ 'a@c.us': { code: 'secret-5215500000001' } })
      .mockResolvedValueOnce(42)
    stub(h.client, 'getChatById').mockResolvedValue({
      ...waChat({ isGroup: true }),
      participants: [],
      addParticipants
    })
    ready(h)

    const odd = await h.adapter.addParticipants('g@g.us', ['a@c.us'])
    const notARecord = await h.adapter.addParticipants('g@g.us', ['a@c.us'])

    expect(JSON.stringify(odd)).not.toContain('5215500000001')
    expect(odd).toEqual({ 'a@c.us': {} })
    expect(notARecord).toEqual({})
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unexpected shape'))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('5215500000001')
  })

  it('keeps the text answers of createGroup and addParticipants', async () => {
    const h = harness()
    stub(h.client, 'createGroup').mockResolvedValue('Some participants could not be added')
    const group = {
      ...waChat({ isGroup: true }),
      participants: [],
      addParticipants: jest.fn().mockResolvedValue('not allowed')
    }
    stub(h.client, 'getChatById').mockResolvedValue(group)
    ready(h)

    await expect(h.adapter.createGroup('t', ['a@c.us'])).resolves.toBe(
      'Some participants could not be added'
    )
    await expect(h.adapter.addParticipants('g@g.us', ['a@c.us'])).resolves.toBe('not allowed')
  })

  it('maps a group notification with a malformed id to nothing instead of throwing', () => {
    const { client, events } = harness()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation()

    expect(() => client.emit('group_join', { id: 42, recipientIds: [] })).not.toThrow()

    expect(events).toHaveLength(0)
  })

  it('maps a business contact whose profile is not loaded as a plain contact', async () => {
    const h = harness()
    stub(h.client, 'getContactById').mockResolvedValue({
      id: wid('b@c.us'),
      number: '1',
      isBusiness: true,
      isEnterprise: false,
      isGroup: false,
      isMe: false,
      isMyContact: false,
      isUser: true,
      isWAContact: true,
      isBlocked: false,
      pushname: 'Shop',
      sectionHeader: '',
      statusMute: false,
      type: 'in',
      businessProfile: undefined
    })
    ready(h)

    const dto = await h.adapter.getContactById('b@c.us')

    expect(dto).not.toHaveProperty('businessProfile')
    expect(dto.id).toBe('b@c.us')
  })

  // What the patched page answers (F30): { result: 'rejected', confirmed } once the VoIP stack took
  // the reject, with `diag` when it could not find or confirm the call
  it.each([
    [
      'the page confirms the call is gone from its list',
      { result: 'rejected', confirmed: true },
      'confirmed'
    ],
    [
      'the page took the reject but still lists the call',
      { result: 'rejected', confirmed: false },
      'unconfirmed'
    ],
    ['the page answers nothing (a library without the patch)', undefined, 'unconfirmed'],
    ['the page answers something unknown', { result: 'maybe' }, 'unconfirmed']
  ])('tells what came of a reject when %s', async (_name, answer, expected) => {
    const h = harness()
    ready(h)
    h.client.emit('call', {
      id: 'c1',
      timestamp: 1,
      isVideo: false,
      isGroup: false,
      fromMe: false,
      canHandleLocally: false,
      webClientShouldHandle: false,
      reject: jest.fn().mockResolvedValue(answer)
    })

    await expect(h.adapter.rejectCall('c1')).resolves.toBe(expected)
    // a call that was rejected is not held any more
    await expect(h.adapter.rejectCall('c1')).resolves.toBe('not_held')
  })

  it('writes what the page found at debug level when it could not confirm the call, and still answers', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined)
    const h = harness()
    ready(h)
    h.client.emit('call', {
      id: 'c1',
      timestamp: 1,
      isVideo: false,
      isGroup: false,
      fromMe: false,
      canHandleLocally: false,
      webClientShouldHandle: false,
      reject: jest.fn().mockResolvedValue({
        result: 'rejected',
        confirmed: false,
        diag: { wasListed: false, collection: { size: 0 } }
      })
    })

    await expect(h.adapter.rejectCall('c1')).resolves.toBe('unconfirmed')

    expect(debug).toHaveBeenCalledWith(
      expect.stringMatching(/^rejectCall report from the page: .*"wasListed":false/)
    )
  })

  it('warns when the page answers nothing, which is what a library without the patch does', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()
    const h = harness()
    ready(h)
    h.client.emit('call', {
      id: 'c1',
      timestamp: 1,
      isVideo: false,
      isGroup: false,
      fromMe: false,
      canHandleLocally: false,
      webClientShouldHandle: false,
      reject: jest.fn().mockResolvedValue(undefined)
    })

    await expect(h.adapter.rejectCall('c1')).resolves.toBe('unconfirmed')

    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/rejectCall.*patch/))
  })

  it('keeps no more calls to reject than CALL_CACHE_SIZE, dropping the oldest', async () => {
    const h = harness({ CALL_CACHE_SIZE: '3' })
    ready(h)
    const reject = jest.fn().mockResolvedValue(undefined)
    for (let index = 0; index < 4; index++) {
      h.client.emit('call', {
        id: `c${index}`,
        timestamp: 1,
        isVideo: false,
        isGroup: false,
        fromMe: false,
        canHandleLocally: false,
        webClientShouldHandle: false,
        reject
      })
    }

    await expect(h.adapter.rejectCall('c0')).resolves.toBe('not_held')
    await expect(h.adapter.rejectCall('c1')).resolves.toBe('unconfirmed')
    await expect(h.adapter.rejectCall('c3')).resolves.toBe('unconfirmed')
  })

  it('rejects a call once when two requests race, and lets a failed reject be retried', async () => {
    const h = harness()
    ready(h)
    let finish: () => void = () => undefined
    const reject = jest
      .fn()
      .mockImplementationOnce(() => new Promise<void>(resolve => (finish = resolve)))
      .mockRejectedValueOnce(new Error('page'))
      .mockResolvedValue(undefined)
    const call = (id: string) => ({
      id,
      timestamp: 1,
      isVideo: false,
      isGroup: false,
      fromMe: false,
      canHandleLocally: false,
      webClientShouldHandle: false,
      reject
    })
    h.client.emit('call', call('c1'))
    h.client.emit('call', call('c2'))

    const first = h.adapter.rejectCall('c1')
    await expect(h.adapter.rejectCall('c1')).resolves.toBe('not_held')
    finish()
    await expect(first).resolves.toBe('unconfirmed')
    expect(reject).toHaveBeenCalledTimes(1)

    await expect(h.adapter.rejectCall('c2')).rejects.toBeInstanceOf(WaOperationError)
    await expect(h.adapter.rejectCall('c2')).resolves.toBe('unconfirmed')
  })

  it('moves a call that fires again to the newest slot of the buffer', async () => {
    const h = harness({ CALL_CACHE_SIZE: '2' })
    ready(h)
    const reject = jest.fn().mockResolvedValue(undefined)
    for (const id of ['a', 'b', 'a', 'c']) {
      h.client.emit('call', {
        id,
        timestamp: 1,
        isVideo: false,
        isGroup: false,
        fromMe: false,
        canHandleLocally: false,
        webClientShouldHandle: false,
        reject
      })
    }

    await expect(h.adapter.rejectCall('b')).resolves.toBe('not_held')
    await expect(h.adapter.rejectCall('a')).resolves.toBe('unconfirmed')
  })

  it('fails a call link the page answered with nothing', async () => {
    const h = harness()
    stub(h.client, 'createCallLink').mockResolvedValue(undefined)
    ready(h)

    await expect(h.adapter.createCallLink(new Date(), 'voice')).rejects.toBeInstanceOf(
      WaOperationError
    )
  })

  it('fails a call link the page could not make instead of answering an empty one', async () => {
    const h = harness()
    stub(h.client, 'createCallLink').mockResolvedValue('')
    ready(h)

    await expect(h.adapter.createCallLink(new Date(), 'voice')).rejects.toBeInstanceOf(
      WaOperationError
    )
  })

  it('lets wwebjs pause between membership requests unless the caller says otherwise', async () => {
    const h = harness()
    const approve = stub(h.client, 'approveGroupMembershipRequests').mockResolvedValue([])
    ready(h)

    await h.adapter.approveGroupMembershipRequests('g@g.us', {})
    await h.adapter.approveGroupMembershipRequests('g@g.us', { requesterIds: 'a@c.us', sleep: 5 })

    expect(approve.mock.calls[0]?.[1]).toEqual({ requesterIds: null, sleep: undefined })
    expect(approve.mock.calls[1]?.[1]).toEqual({ requesterIds: 'a@c.us', sleep: 5 })
  })

  it('passes the arguments of the argument-heavy calls in the right order', async () => {
    const h = harness()
    ready(h)
    const mute = stub(h.client, 'muteChat').mockResolvedValue({ isMuted: true, muteExpiration: 1 })
    const save = stub(h.client, 'saveOrEditAddressbookContact').mockResolvedValue(undefined)
    const unsubscribe = stub(h.client, 'unsubscribeFromChannel').mockResolvedValue(true)
    const invite = stub(h.client, 'sendChannelAdminInvite').mockResolvedValue(true)
    const transfer = stub(h.client, 'transferChannelOwnership').mockResolvedValue(true)
    const link = stub(h.client, 'createCallLink').mockResolvedValue('https://call.example/x')
    const until = new Date('2026-12-01T00:00:00Z')

    await h.adapter.muteChat('c@c.us', until)
    await h.adapter.saveOrEditAddressbookContact('5215500000001', 'Ana', 'Perez', true)
    await h.adapter.unsubscribeFromChannel('n@newsletter', { deleteLocalModels: true })
    await h.adapter.sendChannelAdminInvite('u@c.us', 'n@newsletter', { comment: 'join' })
    await h.adapter.transferChannelOwnership('n@newsletter', 'u@c.us', {
      shouldDismissSelfAsAdmin: true
    })
    await h.adapter.createCallLink(until, 'video')

    expect(mute).toHaveBeenCalledWith('c@c.us', until)
    expect(save).toHaveBeenCalledWith('5215500000001', 'Ana', 'Perez', true)
    expect(unsubscribe).toHaveBeenCalledWith('n@newsletter', { deleteLocalModels: true })
    expect(invite).toHaveBeenCalledWith('u@c.us', 'n@newsletter', { comment: 'join' })
    expect(transfer).toHaveBeenCalledWith('n@newsletter', 'u@c.us', {
      shouldDismissSelfAsAdmin: true
    })
    expect(link).toHaveBeenCalledWith(until, 'video')
  })

  it('builds a client from the factory with the session id in its auth strategy', () => {
    const adapter = createWwebjsClientFactory(config())('support-line', {})
    const client = (adapter as unknown as { client: { authStrategy: unknown } }).client

    expect(client.authStrategy).toMatchObject({ clientId: 'support-line' })
  })
})

// Some packages of the image have advisories that no installable version closes (extract-zip, the
// zod 3 of chromium-bidi), and one has a history of them (basic-ftp). The accepted risk rests on the
// gateway never reaching them: they belong to a browser download, a WebDriver BiDi session and an
// `ftp:` proxy script. A plain Node process starts a client with the options of the gateway (Jest
// keeps its own module registry) and stops at the missing browser. Puppeteer loads its BiDi code only
// after that point, so the protocol and the browser it is asked for are checked on the launch itself
describe('the vulnerable corners of the browser library', () => {
  const LAUNCH = `
    const { dirname } = require('node:path')
    const { Client, NoAuth } = require('whatsapp-web.js')
    const library = dirname(require.resolve('whatsapp-web.js'))
    const puppeteer = require(require.resolve('puppeteer', { paths: [library] }))
    const launch = puppeteer.launch.bind(puppeteer)
    let asked
    puppeteer.launch = options => {
      asked = {
        protocol: options.protocol ?? null,
        browser: options.browser ?? (puppeteer.default ?? puppeteer).defaultBrowser
      }
      return launch(options)
    }
    const options = JSON.parse(process.argv[1])
    const client = new Client({
      ...options,
      authStrategy: new NoAuth(),
      puppeteer: { ...options.puppeteer, executablePath: '/nonexistent/chromium' }
    })
    client.initialize().then(
      () => process.exit(2),
      async error => {
        await new Promise(done => setImmediate(done))
        const modules = Object.keys(require.cache)
        const report = JSON.stringify({ error: error.message, asked, modules })
        // Exit only once the pipe has taken it all: an early exit cuts a long report
        process.stdout.write(report, () => process.exit(0))
      }
    )
  `

  interface LaunchReport {
    error: string
    asked: { protocol: string | null; browser: string }
    modules: string[]
  }

  it.each<[string, Record<string, string>]>([
    ['the default configuration', {}],
    ['a proxy', { PROXY_URL: 'http://user:p%40ss@proxy.example:8080' }]
  ])(
    'are out of reach of a client started with %s',
    async (_name, environment) => {
      // The auth strategy is an object of the library; the child brings its own
      const options = JSON.stringify({
        ...buildClientOptions(config(environment), 'support-line', {}),
        authStrategy: undefined
      })
      const { stdout } = await promisify(execFile)(process.execPath, ['-e', LAUNCH, options], {
        maxBuffer: 16 * 1024 * 1024,
        // Below the limit of the test: a start that hangs must not leave the process behind
        timeout: 45_000
      })
      const { error, asked, modules } = JSON.parse(stdout) as LaunchReport
      const loaded = (name: string) => modules.some(file => file.includes(`/node_modules/${name}/`))

      // The control: the launch was reached, and a loaded package is seen
      expect(error).toContain('/nonexistent/chromium')
      expect(loaded('@puppeteer/browsers')).toBe(true)
      // Chrome over the default protocol, CDP: Firefox or `webDriverBiDi` would bring in BiDi
      expect(asked).toEqual({ protocol: null, browser: 'chrome' })
      // No zod at all: the only copy this process could reach is the zod 3 of chromium-bidi
      const unwanted = ['extract-zip', 'chromium-bidi', 'zod', 'basic-ftp', 'get-uri']
      expect(unwanted.filter(loaded)).toEqual([])
    },
    60_000
  )
})
