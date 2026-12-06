import { buildMessageDto } from '../../tests/helpers/fake-whatsapp-client.js'
import type { StoredMessage } from '../database/models.js'
import type { MessageDto } from '../types/dto.js'

import { toMessageDto, toNewStoredMessage } from './event-pipeline.storage.js'

const SENT = '2026-10-27T12:00:00.000Z'
const RECEIVED = '2026-10-27T12:00:09.000Z'

const dto = buildMessageDto({
  id: 'm1',
  chatId: 'chat@c.us',
  fromMe: false,
  body: 'hello',
  sentAt: SENT,
  receivedAt: RECEIVED,
  raw: { text: 'hello' },
  origin: { kind: 'click_to_whatsapp_ad', title: 'Ad' }
})

describe('toNewStoredMessage', () => {
  it('maps an incoming message to its row', () => {
    const row = toNewStoredMessage('s1', dto, true, true)

    expect(row).toMatchObject({
      id: 'm1',
      sessionId: 's1',
      chatId: 'chat@c.us',
      direction: 'in',
      fromMe: false,
      type: 'chat',
      body: 'hello',
      hasMedia: false,
      ack: 1,
      origin: dto.origin
    })
    expect(row.sentAt).toEqual(new Date(SENT))
    expect(row.receivedAt).toEqual(new Date(RECEIVED))
    expect(row.dto).toEqual(JSON.parse(JSON.stringify(dto)))
  })

  it('stores a message without an ack with a null ack and reads it back', () => {
    const noAck = buildMessageDto({ ack: null })
    const row = toNewStoredMessage('s1', noAck, true, true)

    expect(row.ack).toBeNull()
    expect(toMessageDto({ dto: row.dto, ack: row.ack } as unknown as StoredMessage)).toEqual(noAck)
  })

  // The copy kept in `dto` is the one of the moment of the upsert; only the column follows the acks
  it.each([3, -1, null])('reads the ack from its column (%s)', ack => {
    const row = toNewStoredMessage('s1', dto, true, true)

    expect(toMessageDto({ dto: row.dto, ack } as unknown as StoredMessage)?.ack).toBe(ack)
  })

  it('marks the messages of the session as outgoing and leaves the origin out when there is none', () => {
    const row = toNewStoredMessage('s1', buildMessageDto({ fromMe: true }), true, true)

    expect(row.direction).toBe('out')
    expect('origin' in row).toBe(false)
  })

  it('drops the keys that are undefined, which Prisma would refuse in a Json column', () => {
    const row = toNewStoredMessage(
      's1',
      buildMessageDto({ duration: undefined, author: undefined }),
      true,
      true
    )

    expect(Object.keys(row.dto as object)).not.toContain('duration')
    expect(Object.keys(row.dto as object)).not.toContain('author')
  })

  it('keeps neither the text nor the raw copy when bodies are not stored', () => {
    const row = toNewStoredMessage('s1', dto, false, true)

    expect(row.body).toBeNull()
    expect(row.dto).toMatchObject({ id: 'm1', body: '' })
    expect(JSON.stringify(row.dto)).not.toContain('hello')
    expect(Object.keys(row.dto as object)).not.toContain('raw')
  })
})

describe('toMessageDto', () => {
  const stored = (value: unknown, ack: number | null = dto.ack): StoredMessage =>
    ({ dto: value, ack }) as unknown as StoredMessage

  it('reads back what was stored', () => {
    const row = toNewStoredMessage('s1', dto, true, true)

    expect(toMessageDto(stored(row.dto))).toEqual(dto)
  })

  it('gives undefined for a row that no longer fits the DTO', () => {
    expect(toMessageDto(stored({ id: 'm1' }))).toBeUndefined()
    expect(toMessageDto(stored(null))).toBeUndefined()
  })
})

describe('toNewStoredMessage policy text', () => {
  const dto = (overrides: Partial<MessageDto>): MessageDto =>
    buildMessageDto({ fromMe: false, ...overrides })

  it('keeps a short incoming text for the policy only when bodies are not stored', () => {
    expect(toNewStoredMessage('s', dto({ body: 'stop' }), false, true).policyText).toBe('stop')
    expect(toNewStoredMessage('s', dto({ body: 'stop' }), true, true)).not.toHaveProperty(
      'policyText'
    )
  })

  it('keeps the text as the policy compares it, so padding and case do not hide a keyword', () => {
    const padded = `  STOP${' '.repeat(100)}now\n`
    expect(toNewStoredMessage('s', dto({ body: padded }), false, true).policyText).toBe('stop now')
    const longKeyword = 'x'.repeat(64)
    expect(
      toNewStoredMessage('s', dto({ body: `${longKeyword}${' '.repeat(80)}` }), false, true)
        .policyText
    ).toBe(longKeyword)
  })

  it('keeps up to 128 normalized characters, and nothing past them or past 1024 raw ones', () => {
    const text = (body: string) => toNewStoredMessage('s', dto({ body }), false, true).policyText
    expect(text('x'.repeat(128))).toBe('x'.repeat(128))
    expect(text('x'.repeat(129))).toBeUndefined()
    expect(text(`stop${' '.repeat(1020)}`)).toBe('stop')
    expect(text(`stop${' '.repeat(1021)}`)).toBeUndefined()
    expect(text(' \n\t ')).toBeUndefined()
  })

  it('keeps no text and the whole body when bodies are stored, padded or not', () => {
    const stored = toNewStoredMessage('s', dto({ body: '  STOP  ' }), true, true)
    expect(stored).not.toHaveProperty('policyText')
    expect(stored.body).toBe('  STOP  ')
    expect(
      toNewStoredMessage('s', dto({ body: '  STOP  ', fromMe: true }), false, true)
    ).not.toHaveProperty('policyText')
  })

  it('keeps nothing when no send policy will clear it', () => {
    expect(toNewStoredMessage('s', dto({ body: 'stop' }), false, false)).not.toHaveProperty(
      'policyText'
    )
  })

  it('keeps nothing for an empty, long or own message', () => {
    expect(toNewStoredMessage('s', dto({ body: '' }), false, true)).not.toHaveProperty('policyText')
    expect(toNewStoredMessage('s', dto({ body: 'x'.repeat(129) }), false, true)).not.toHaveProperty(
      'policyText'
    )
    expect(
      toNewStoredMessage('s', dto({ body: 'stop', fromMe: true }), false, true)
    ).not.toHaveProperty('policyText')
  })
})
