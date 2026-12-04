import { buildMessageDto } from '../../tests/helpers/fake-whatsapp-client.js'
import {
  ConflictError,
  NotFoundError,
  ServiceBusyError,
  ValidationError
} from '../common/errors.js'
import type { AppConfig } from '../config/env.schema.js'
import { ChannelPostBody } from '../types/channels.dto.js'
import { SendMessageBody } from '../types/messages.dto.js'
import type { PolicyDecision } from '../types/send-policy.dto.js'
import type { SessionManager } from '../whatsapp/session-manager.service.js'
import type { WhatsAppClientPort } from '../whatsapp/whatsapp-client.port.js'

import type { HumanizeDefaultsService } from './humanize-defaults.service.js'
import type { IdempotentSendService } from './idempotent-send.service.js'
import type { MediaResolverService } from './media-resolver.service.js'
import { MessageSendService } from './message-send.service.js'
import type { RecipientResolverService } from './recipient-resolver.service.js'
import type { SendPolicyService } from './send-policy.service.js'
import type { NewSendJob } from './send-queue.job.js'

const CHAT = '5215500000001@c.us'

function build(
  options: {
    policy?: PolicyDecision
    original?: ReturnType<typeof buildMessageDto> | null
    replay?: { jobId: string; replayed: boolean }
    queueDown?: boolean
    queueFull?: boolean
    notReady?: boolean
  } = {}
) {
  const send = jest.fn(
    (_job: NewSendJob, _options: { waitMs?: number; deadline?: number; requestHash?: string }) =>
      Promise.resolve({ jobId: 'job-1', replayed: false })
  )
  const peek = jest.fn((_session: string, _key: string, _hash: string) =>
    Promise.resolve(options.replay)
  )
  const assertAvailable = jest.fn(() => {
    if (options.queueDown)
      throw new ServiceBusyError('QUEUE_UNAVAILABLE', 1, true, 'queue down', { queued: false })
  })
  const ensureRoom = jest.fn((_session: string) =>
    options.queueFull
      ? Promise.reject(new ServiceBusyError('SEND_QUEUE_FULL', 1, true, 'queue full'))
      : Promise.resolve()
  )
  const resolve = jest.fn((_session: string, to: string) =>
    Promise.resolve(to.includes('@') ? to : CHAT)
  )
  const media = { resolve: jest.fn(() => Promise.resolve({ mimetype: 'image/png', data: 'QUJD' })) }
  const check = jest.fn(() => Promise.resolve(options.policy ?? { decision: 'allow' as const }))
  const getMessageById = jest.fn(() =>
    Promise.resolve(
      options.original === undefined ? buildMessageDto({ chatId: '999@g.us' }) : options.original
    )
  )
  const humanize = jest.fn((_session: string, requested: unknown, type: string) =>
    Promise.resolve(requested ?? (type === 'text' ? { typing: 'auto' as const } : undefined))
  )
  const service = new MessageSendService(
    {
      WA_CALL_TIMEOUT_MS: 60_000,
      SEND_SYNC_TIMEOUT_MS: 60_000,
      SEND_ENQUEUE_TIMEOUT_MS: 5000
    } as AppConfig,
    {
      requireReady: () => {
        if (options.notReady) throw new ConflictError('SESSION_NOT_READY', 'not ready')
        return { getMessageById } as unknown as WhatsAppClientPort
      }
    } as unknown as SessionManager,
    { resolve } as unknown as RecipientResolverService,
    media as unknown as MediaResolverService,
    { check } as unknown as SendPolicyService,
    {
      send,
      peek,
      ensureRoom,
      assertQueueAvailable: assertAvailable
    } as unknown as IdempotentSendService,
    { resolve: humanize } as unknown as HumanizeDefaultsService
  )
  const jobOf = (): NewSendJob => {
    const [first] = send.mock.calls
    if (!first) throw new Error('nothing was sent')
    return first[0]
  }
  return {
    service,
    send,
    peek,
    check,
    media,
    resolve,
    humanize,
    jobOf,
    assertAvailable,
    ensureRoom
  }
}

const parse = (body: unknown): SendMessageBody => SendMessageBody.parse(body)
const request = { sessionId: 's', wait: true }

describe('MessageSendService', () => {
  describe('a queue with no room', () => {
    const image = { to: CHAT, type: 'media', source: { url: 'https://example.com/a.png' } }

    it.each([
      ['a send', (s: MessageSendService) => s.send(request, parse(image))],
      [
        'a channel post',
        (s: MessageSendService) =>
          s.postToChannel(request, '1@newsletter', {
            type: 'media',
            source: { url: 'https://example.com/a.png' }
          } as never)
      ]
    ])('refuses %s with media before downloading anything', async (_name, act) => {
      const { service, media, send } = build({ queueFull: true })

      await expect(act(service)).rejects.toMatchObject({ code: 'SEND_QUEUE_FULL' })

      expect(media.resolve).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it('does not ask for a send that downloads nothing: the queue itself decides', async () => {
      const { service, ensureRoom } = build()

      await service.send(request, parse({ to: CHAT, type: 'text', body: 'x' }))

      expect(ensureRoom).not.toHaveBeenCalled()
    })

    it('answers the replay of a key that ended even when the queue is full', async () => {
      const { service, ensureRoom } = build({
        queueFull: true,
        replay: { jobId: 'idem-1', replayed: true }
      })

      await expect(
        service.send({ ...request, idempotencyKey: 'k' }, parse(image))
      ).resolves.toMatchObject({ replayed: true })
      expect(ensureRoom).not.toHaveBeenCalled()
    })
  })

  // The HTTP backstop answers 504 after 185 s here, and the handler goes on: whatever it queues after
  // that is a send the caller believes failed
  describe('a request that took too long to prepare', () => {
    const image = {
      to: CHAT,
      type: 'media',
      source: { url: 'https://example.com/a.png' }
    }
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    const slow = (media: { resolve: jest.Mock }, ms: number): void => {
      media.resolve.mockImplementationOnce(
        () =>
          new Promise(resolve =>
            setTimeout(() => resolve({ mimetype: 'image/png', data: 'QUJD' }), ms)
          )
      )
    }

    it('is refused with 503, nothing queued, instead of queued behind a 504', async () => {
      const { service, send, media } = build()
      slow(media, 168_000)

      const outcome = service.send(request, parse(image)).catch((error: unknown) => error)
      await jest.advanceTimersByTimeAsync(168_000)

      expect(await outcome).toMatchObject({
        code: 'PREPARATION_TIMEOUT',
        status: 503,
        nothingQueued: true,
        details: { queued: false }
      })
      expect(send).not.toHaveBeenCalled()
    })

    it('hands the queue the moment the send may no longer be queued, counted from the start', async () => {
      const { service, send, media } = build()
      const start = Date.now()
      slow(media, 100_000)

      const outcome = service.send(request, parse(image))
      await jest.advanceTimersByTimeAsync(100_000)
      await outcome

      // 185 s of the backstop, less 15 s for the queue and 2 s of margin
      expect(send.mock.calls[0]?.[1]).toMatchObject({ waitMs: 60_000, deadline: start + 168_000 })
    })

    it.each([
      [
        'a reply',
        (s: MessageSendService) =>
          s.reply(request, 'm1', { to: CHAT, type: 'text', body: 'x' } as never)
      ],
      ['a forward', (s: MessageSendService) => s.forward(request, 'm1', CHAT)],
      [
        'a channel post',
        (s: MessageSendService) =>
          s.postToChannel(
            request,
            '1@newsletter',
            ChannelPostBody.parse({ type: 'text', body: 'x' })
          )
      ]
    ])('covers %s too', async (_name, run) => {
      const { service, send, check } = build()
      check.mockImplementationOnce(
        () => new Promise(resolve => setTimeout(() => resolve({ decision: 'allow' }), 170_000))
      )

      const outcome = run(service).catch((error: unknown) => error)
      await jest.advanceTimersByTimeAsync(170_000)

      expect(await outcome).toMatchObject({ code: 'PREPARATION_TIMEOUT' })
      expect(send).not.toHaveBeenCalled()
    })
  })

  describe('with the send queue down', () => {
    const channelBody = ChannelPostBody.parse({ type: 'text', body: 'x' })

    it.each([
      [
        'send',
        (s: MessageSendService) =>
          s.send(request, parse({ to: '+5215500000001', type: 'text', body: 'x' }))
      ],
      [
        'reply',
        (s: MessageSendService) =>
          s.reply(request, 'm1', { to: CHAT, type: 'text', body: 'x' } as never)
      ],
      [
        'reply to the chat of the message',
        (s: MessageSendService) => s.reply(request, 'm1', { type: 'text', body: 'x' } as never)
      ],
      [
        'channel post',
        (s: MessageSendService) => s.postToChannel(request, '1@newsletter', channelBody)
      ],
      ['forward', (s: MessageSendService) => s.forward(request, 'm1', '+5215500000001')]
    ])(
      'refuses a %s with 503 before it resolves, checks or queues anything',
      async (_name, run) => {
        const { service, send, resolve, check } = build({ queueDown: true })

        await expect(run(service)).rejects.toMatchObject({ code: 'QUEUE_UNAVAILABLE', status: 503 })

        expect(resolve).not.toHaveBeenCalled()
        expect(check).not.toHaveBeenCalled()
        expect(send).not.toHaveBeenCalled()
      }
    )

    it('still answers the replay of a key that ended, which needs no queue', async () => {
      const { service, send } = build({
        queueDown: true,
        replay: { jobId: 'job-0', replayed: true }
      })

      await expect(
        service.send(
          { ...request, idempotencyKey: 'k' },
          parse({ to: CHAT, type: 'text', body: 'x' })
        )
      ).resolves.toEqual({ jobId: 'job-0', replayed: true })
      expect(send).not.toHaveBeenCalled()
    })
  })

  it('queues text for the resolved chat and waits SEND_SYNC_TIMEOUT_MS', async () => {
    const { service, send, jobOf } = build()

    const result = await service.send(
      { ...request, idempotencyKey: 'k1' },
      parse({ to: '+52 55 0000 0001', type: 'text', body: 'hola', humanize: { typing: 'auto' } })
    )

    expect(result).toEqual({ jobId: 'job-1', replayed: false })
    expect(jobOf()).toEqual({
      sessionId: 's',
      chatId: CHAT,
      content: { type: 'text', body: 'hola' },
      options: {},
      humanize: { typing: 'auto' },
      idempotencyKey: 'k1'
    })
    expect(send.mock.calls[0]?.[1]).toEqual({
      waitMs: 60_000,
      deadline: expect.any(Number) as number,
      requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown
    })
  })

  it('does not wait with wait=false', async () => {
    const { service, send } = build()

    await service.send(
      { sessionId: 's', wait: false },
      parse({ to: CHAT, type: 'text', body: 'x' })
    )

    expect(send.mock.calls[0]?.[1]).toEqual({ deadline: expect.any(Number) as number })
  })

  it('maps the common options one to one', async () => {
    const { service, jobOf } = build()

    await service.send(
      request,
      parse({
        to: CHAT,
        type: 'text',
        body: 'x',
        quotedMessageId: 'q1',
        ignoreQuoteErrors: true,
        mentions: ['5215500000002@c.us'],
        groupMentions: [{ subject: 'G', id: '1@g.us' }],
        linkPreview: false,
        parseVCards: false,
        sendSeen: true,
        waitUntilMsgSent: true
      })
    )

    expect(jobOf().options).toEqual({
      quotedMessageId: 'q1',
      ignoreQuoteErrors: true,
      mentions: ['5215500000002@c.us'],
      groupMentions: [{ subject: 'G', id: '1@g.us' }],
      linkPreview: false,
      parseVCards: false,
      sendSeen: true,
      waitUntilMsgSent: true
    })
  })

  it('resolves the media and maps its options', async () => {
    const { service, media, jobOf } = build()

    await service.send(
      request,
      parse({
        to: CHAT,
        type: 'media',
        source: { url: 'https://cdn.example.com/a.png' },
        caption: 'look',
        asDocument: true,
        asVoice: true,
        asGif: true,
        asSticker: true,
        stickerName: 'n',
        stickerAuthor: 'a',
        stickerCategories: ['😀'],
        asHd: true,
        viewOnce: true
      })
    )

    expect(media.resolve).toHaveBeenCalledWith('s', { url: 'https://cdn.example.com/a.png' })
    expect(jobOf().content).toEqual({
      type: 'media',
      media: { mimetype: 'image/png', data: 'QUJD' }
    })
    expect(jobOf().options).toEqual({
      caption: 'look',
      sendMediaAsDocument: true,
      sendAudioAsVoice: true,
      sendVideoAsGif: true,
      sendMediaAsSticker: true,
      stickerName: 'n',
      stickerAuthor: 'a',
      stickerCategories: ['😀'],
      sendMediaAsHd: true,
      isViewOnce: true
    })
  })

  it.each([
    [
      'location',
      { type: 'location', latitude: 19.4, longitude: -99.1, name: 'Zócalo' },
      { type: 'location', latitude: 19.4, longitude: -99.1, name: 'Zócalo' }
    ],
    [
      'contacts',
      { type: 'contacts', contactIds: ['5215500000002@c.us', '5215500000003@c.us'] },
      { type: 'contacts', contactIds: ['5215500000002@c.us', '5215500000003@c.us'] }
    ],
    [
      'a contact by id',
      { type: 'contact', contactId: '5215500000002@c.us' },
      { type: 'contacts', contactIds: ['5215500000002@c.us'] }
    ],
    [
      'a poll',
      { type: 'poll', name: '¿Cuándo?', options: ['Hoy', 'Mañana'], allowMultipleAnswers: true },
      { type: 'poll', name: '¿Cuándo?', options: ['Hoy', 'Mañana'], allowMultipleAnswers: true }
    ],
    [
      'an event',
      { type: 'event', name: 'Demo', startTime: '2026-02-01T10:00:00.000Z', location: 'HQ' },
      {
        type: 'event',
        name: 'Demo',
        startTime: new Date('2026-02-01T10:00:00.000Z'),
        location: 'HQ'
      }
    ]
  ])('sends %s', async (_label, body, content) => {
    const { service, jobOf } = build()

    await service.send(request, parse({ to: CHAT, ...body }))

    expect(jobOf().content).toEqual(content)
  })

  it('sends a vCard as text that WhatsApp parses', async () => {
    const { service, jobOf } = build()

    await service.send(
      request,
      parse({ to: CHAT, type: 'contact', vcard: 'BEGIN:VCARD\nEND:VCARD' })
    )

    expect(jobOf().content).toEqual({ type: 'text', body: 'BEGIN:VCARD\nEND:VCARD' })
    expect(jobOf().options).toEqual({ parseVCards: true })
  })

  it('refuses a contact with both or neither of contactId and vcard before anything runs', () => {
    expect(() => parse({ to: CHAT, type: 'contact' })).toThrow('Send either contactId or vcard')
    expect(() =>
      parse({ to: CHAT, type: 'contact', contactId: '5215500000002@c.us', vcard: 'x' })
    ).toThrow('Send either contactId or vcard')
  })

  it('sends the invite of a group as its link, with a preview', async () => {
    const { service, jobOf } = build()

    await service.send(
      request,
      parse({ to: CHAT, type: 'groupInvite', inviteCode: 'AbCdEfGhIjKl' })
    )

    expect(jobOf().content).toEqual({
      type: 'text',
      body: 'https://chat.whatsapp.com/AbCdEfGhIjKl'
    })
    expect(jobOf().options).toEqual({ linkPreview: true })
  })

  it('stops a send the policy rejects, before queueing it', async () => {
    const { service, send, check } = build({
      policy: { decision: 'reject', code: 'RECIPIENT_SUPPRESSED', rule: 'SUPPRESSED' as never }
    })

    await expect(
      service.send(request, parse({ to: CHAT, type: 'text', body: 'hola' }))
    ).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED', details: { rule: 'SUPPRESSED' } })
    expect(check).toHaveBeenCalledWith({ sessionId: 's', chatId: CHAT, body: 'hola', waitedMs: 0 })
    expect(send).not.toHaveBeenCalled()
  })

  // Plan 10.4: which refusal a session that is not ready gets depends on the recipient, in a fixed
  // order: it is resolved first, and only a number nobody looked up recently needs the session
  describe('the order of the refusals', () => {
    const rejected = {
      decision: 'reject' as const,
      code: 'POLICY_BLOCKED' as const,
      rule: 'COLD_SENDS_DISABLED' as never
    }

    it('answers a number that cannot be looked up before the policy is asked', async () => {
      const { service, resolve, check, send } = build({ policy: rejected })
      resolve.mockRejectedValueOnce(new ConflictError('SESSION_NOT_READY', 'not ready'))

      await expect(
        service.send(request, parse({ to: '5215500000000', type: 'text', body: 'x' }))
      ).rejects.toMatchObject({ code: 'SESSION_NOT_READY' })

      expect(check).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it('asks the policy of a resolved chat without asking whether the session is ready', async () => {
      const { service, send } = build({ policy: rejected, notReady: true })

      await expect(
        service.send(request, parse({ to: CHAT, type: 'text', body: 'x' }))
      ).rejects.toMatchObject({ code: 'POLICY_BLOCKED' })

      expect(send).not.toHaveBeenCalled()
    })
  })

  describe('the order of the work', () => {
    it('asks the policy before it downloads any media', async () => {
      const { service, media } = build({
        policy: { decision: 'reject', code: 'RECIPIENT_SUPPRESSED', rule: 'SUPPRESSED' as never }
      })

      await expect(
        service.send(
          request,
          parse({ to: CHAT, type: 'media', source: { url: 'https://cdn.example.com/a.png' } })
        )
      ).rejects.toMatchObject({ code: 'RECIPIENT_SUPPRESSED' })
      expect(media.resolve).not.toHaveBeenCalled()
    })

    it.each([
      [
        'a media sends its caption',
        { type: 'media', source: { base64: 'QUJD', mimetype: 'image/png' }, caption: 'look' },
        'look'
      ],
      ['a vCard sends its text', { type: 'contact', vcard: 'BEGIN:VCARD' }, 'BEGIN:VCARD'],
      [
        'a group invite sends its link',
        { type: 'groupInvite', inviteCode: 'AbCdEfGhIjKl' },
        'https://chat.whatsapp.com/AbCdEfGhIjKl'
      ],
      ['a location has no text', { type: 'location', latitude: 1, longitude: 2 }, undefined]
    ])('gives the policy what the recipient will read: %s', async (_label, body, text) => {
      const { service, check } = build()

      await service.send(request, parse({ to: CHAT, ...body }))

      expect(check).toHaveBeenCalledWith({ sessionId: 's', chatId: CHAT, body: text, waitedMs: 0 })
    })

    it('queues the send when the policy only delays it: pacing is the worker job, never an error', async () => {
      const { service, send } = build({
        policy: { decision: 'delay', delayMs: 5000, rule: 'SESSION_MAX_PER_MINUTE' as never }
      })

      await service.send(request, parse({ to: CHAT, type: 'text', body: 'hola' }))

      expect(send).toHaveBeenCalledTimes(1)
    })

    it('fails before queueing when the recipient or the media cannot be resolved', async () => {
      const failing = build()
      failing.resolve.mockRejectedValueOnce(new NotFoundError('NOT_FOUND', 'no'))
      await expect(
        failing.service.send(request, parse({ to: '5215500000001', type: 'text', body: 'x' }))
      ).rejects.toBeInstanceOf(NotFoundError)
      expect(failing.send).not.toHaveBeenCalled()

      const noMedia = build()
      noMedia.media.resolve.mockRejectedValueOnce(new ValidationError('VALIDATION_ERROR', 'bad'))
      await expect(
        noMedia.service.send(
          request,
          parse({ to: CHAT, type: 'media', source: { base64: 'QUJD', mimetype: 'image/png' } })
        )
      ).rejects.toBeInstanceOf(ValidationError)
      expect(noMedia.send).not.toHaveBeenCalled()
    })
  })

  describe('idempotent replays', () => {
    const keyed = { ...request, idempotencyKey: 'k1' }
    const body = { to: CHAT, type: 'text', body: 'hola' }

    it('answers a key used before without resolving, checking or queueing anything', async () => {
      const { service, send, resolve, check, media } = build({
        replay: { jobId: 'old', replayed: true }
      })

      await expect(service.send(keyed, parse(body))).resolves.toEqual({
        jobId: 'old',
        replayed: true
      })
      expect(resolve).not.toHaveBeenCalled()
      expect(check).not.toHaveBeenCalled()
      expect(media.resolve).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    })

    it('does not look at all without a key', async () => {
      const { service, peek } = build()

      await service.send(request, parse(body))

      expect(peek).not.toHaveBeenCalled()
    })

    it('hashes the request as it was written, so it does not change with what is resolved', async () => {
      const first = build()
      await first.service.send(keyed, parse(body))
      const second = build()
      second.resolve.mockResolvedValue('999@c.us')
      second.humanize.mockResolvedValue({ typing: 99 })
      await second.service.send(keyed, parse(body))

      const hashOf = (built: ReturnType<typeof build>) => built.send.mock.calls[0]?.[1]?.requestHash
      expect(hashOf(first)).toMatch(/^[0-9a-f]{64}$/)
      expect(hashOf(second)).toBe(hashOf(first))
      expect(first.peek.mock.calls[0]?.[2]).toBe(hashOf(first))
    })

    it('hashes another request differently, a reply and a forward included', async () => {
      const hashes = new Set<string | undefined>()
      for (const run of [
        (s: MessageSendService) => s.send(keyed, parse(body)),
        (s: MessageSendService) => s.send(keyed, parse({ ...body, body: 'otro' })),
        (s: MessageSendService) => s.reply(keyed, 'm1', { type: 'text', body: 'hola', to: CHAT }),
        (s: MessageSendService) => s.reply(keyed, 'm2', { type: 'text', body: 'hola', to: CHAT }),
        (s: MessageSendService) => s.forward(keyed, 'm1', CHAT),
        (s: MessageSendService) => s.forward(keyed, 'm1', '5215500000009@c.us')
      ]) {
        const built = build()
        await run(built.service)
        hashes.add(built.send.mock.calls[0]?.[1]?.requestHash)
      }

      expect(hashes.size).toBe(6)
    })

    it('does not resolve the chat of a reply it can already answer', async () => {
      const { service } = build({ replay: { jobId: 'old', replayed: true } })
      const getMessageById = jest.fn()
      Object.assign(service, { chatOf: getMessageById })

      await service.reply(keyed, 'm1', { type: 'text', body: 'x' })

      expect(getMessageById).not.toHaveBeenCalled()
    })
  })

  describe('humanize', () => {
    it('gives a text the humanize the defaults resolve, and a media none', async () => {
      const { service, humanize, jobOf } = build()

      await service.send(request, parse({ to: CHAT, type: 'text', body: 'x' }))
      expect(humanize).toHaveBeenLastCalledWith('s', undefined, 'text')
      expect(jobOf().humanize).toEqual({ typing: 'auto' })

      const media = build()
      await media.service.send(
        request,
        parse({ to: CHAT, type: 'media', source: { base64: 'QUJD', mimetype: 'image/png' } })
      )
      expect(media.humanize).toHaveBeenLastCalledWith('s', undefined, 'media')
      expect(media.jobOf().humanize).toBeUndefined()
    })

    it('passes the humanize of the request to be kept', async () => {
      const { service, humanize, jobOf } = build()

      await service.send(
        request,
        parse({ to: CHAT, type: 'text', body: 'x', humanize: { typing: 5 } })
      )

      expect(humanize).toHaveBeenLastCalledWith('s', { typing: 5 }, 'text')
      expect(jobOf().humanize).toEqual({ typing: 5 })
    })
  })

  describe('forward', () => {
    it('queues a forward for the resolved chat with the key, the policy and the wait of any send', async () => {
      const { service, send, check, jobOf } = build()

      const result = await service.forward(
        { ...request, idempotencyKey: 'k9' },
        'm-1',
        '5215500000001'
      )

      expect(result).toEqual({ jobId: 'job-1', replayed: false })
      expect(jobOf()).toEqual({
        sessionId: 's',
        chatId: CHAT,
        content: { type: 'forward', messageId: 'm-1' },
        idempotencyKey: 'k9'
      })
      expect(check).toHaveBeenCalledWith({
        sessionId: 's',
        chatId: CHAT,
        body: undefined,
        waitedMs: 0
      })
      expect(send.mock.calls[0]?.[1]).toEqual({
        waitMs: 60_000,
        deadline: expect.any(Number) as number,
        requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown
      })
    })

    it('stops at a rejection of the policy like any send', async () => {
      const { service, send } = build({
        policy: { decision: 'reject', code: 'RECIPIENT_SUPPRESSED', rule: 'SUPPRESSED' as never }
      })

      await expect(service.forward(request, 'm-1', CHAT)).rejects.toMatchObject({
        code: 'RECIPIENT_SUPPRESSED'
      })
      expect(send).not.toHaveBeenCalled()
    })
  })

  describe('reply', () => {
    it('quotes the message and goes to its chat when `to` is missing', async () => {
      const { service, jobOf } = build()

      await service.reply(request, 'orig-1', { type: 'text', body: 'ok' })

      expect(jobOf().chatId).toBe('999@g.us')
      expect(jobOf().options).toEqual({ quotedMessageId: 'orig-1' })
    })

    it('goes where `to` says', async () => {
      const { service, jobOf } = build()

      await service.reply(request, 'orig-1', { type: 'text', body: 'ok', to: CHAT })

      expect(jobOf().chatId).toBe(CHAT)
    })

    it('404s when the message does not exist', async () => {
      const { service } = build({ original: null })

      await expect(
        service.reply(request, 'gone', { type: 'text', body: 'ok' })
      ).rejects.toBeInstanceOf(NotFoundError)
    })
  })
})

describe('post to a channel', () => {
  const CHANNEL = '120363000000000001@newsletter'

  it('queues the post for the channel, with no humanize even when the session has defaults', async () => {
    const { service, jobOf, humanize, check } = build()

    await service.postToChannel(
      { ...request, idempotencyKey: 'k1' },
      CHANNEL,
      ChannelPostBody.parse({ type: 'text', body: 'Nueva colección', mentions: [CHAT] })
    )

    expect(jobOf()).toEqual({
      sessionId: 's',
      chatId: CHANNEL,
      content: { type: 'text', body: 'Nueva colección' },
      options: { mentions: [CHAT] },
      idempotencyKey: 'k1'
    })
    expect(humanize).not.toHaveBeenCalled()
    // The policy sees the channel like any other chat, with the text of the post
    expect(check).toHaveBeenCalledWith({
      sessionId: 's',
      chatId: CHANNEL,
      body: 'Nueva colección',
      waitedMs: 0
    })
  })

  it('resolves the media of a post and keeps its caption', async () => {
    const { service, jobOf, media } = build()

    await service.postToChannel(
      request,
      CHANNEL,
      ChannelPostBody.parse({
        type: 'media',
        source: { base64: 'QUJD', mimetype: 'image/png' },
        caption: 'Foto'
      })
    )

    expect(media.resolve).toHaveBeenCalledWith('s', { base64: 'QUJD', mimetype: 'image/png' })
    expect(jobOf().content).toEqual({
      type: 'media',
      media: { mimetype: 'image/png', data: 'QUJD' }
    })
    expect(jobOf().options).toEqual({ caption: 'Foto' })
  })

  it('answers the first result again for the same key and post, and does not queue twice', async () => {
    const { service, send } = build({ replay: { jobId: 'job-0', replayed: true } })

    await expect(
      service.postToChannel(
        { ...request, idempotencyKey: 'k1' },
        CHANNEL,
        ChannelPostBody.parse({ type: 'text', body: 'hola' })
      )
    ).resolves.toEqual({ jobId: 'job-0', replayed: true })
    expect(send).not.toHaveBeenCalled()
  })

  it('refuses a poll sent with messages.send to a channel id before anything is queued', async () => {
    const { service, send } = build()

    await expect(
      service.send(request, parse({ to: CHANNEL, type: 'poll', name: 'Q', options: ['a', 'b'] }))
    ).rejects.toBeInstanceOf(ValidationError)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not humanize a text sent with messages.send to a channel id', async () => {
    const { service, jobOf, humanize } = build()

    await service.send(
      request,
      parse({ to: CHANNEL, type: 'text', body: 'hola', humanize: { typing: 'auto' } })
    )

    expect(jobOf().humanize).toBeUndefined()
    expect(humanize).not.toHaveBeenCalled()
  })

  it('refuses a quote or a media flag sent to a channel, which the channel call cannot carry', async () => {
    const { service, send } = build()

    await expect(
      service.send(
        request,
        parse({ to: CHANNEL, type: 'text', body: 'hola', quotedMessageId: 'false_x@c.us_A' })
      )
    ).rejects.toBeInstanceOf(ValidationError)
    await expect(
      service.send(
        request,
        parse({
          to: CHANNEL,
          type: 'media',
          source: { url: 'https://example.com/a.png' },
          asSticker: true
        })
      )
    ).rejects.toBeInstanceOf(ValidationError)
    expect(send).not.toHaveBeenCalled()
  })

  it('refuses to forward a message to a channel', async () => {
    const { service, send } = build()

    await expect(service.forward(request, 'false_x@c.us_A', CHANNEL)).rejects.toBeInstanceOf(
      ValidationError
    )
    expect(send).not.toHaveBeenCalled()
  })
})
