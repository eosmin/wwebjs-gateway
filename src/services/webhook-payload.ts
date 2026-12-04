import { base64Padding } from '../common/lib/base64.js'
import type { AppConfig } from '../config/env.schema.js'
import type { Webhook } from '../database/models.js'
import { REDACTED } from '../infra/logger/redaction.js'
import { CREDENTIAL_EVENTS, type EventEnvelope, type WaEventName } from '../types/events.js'

import type { DeliveryEnvelope } from './delivery-queue.service.js'

export interface PayloadOptions {
  // Whether the messages keep their sanitized `raw`
  includeRaw: boolean
  mediaMode: 'none' | 'reference' | 'inline'
  inlineMediaMaxBytes: number
}

// What a webhook takes now. With INCLUDE_RAW off nothing carries `raw`, whatever a webhook chose
// while it was on; with it on, the webhook's own choice stands
export function payloadOptions(
  webhook: Pick<Webhook, 'includeRaw' | 'mediaMode'>,
  config: Pick<AppConfig, 'INCLUDE_RAW' | 'WEBHOOK_INLINE_MEDIA_MAX_BYTES'>
): PayloadOptions {
  return {
    includeRaw: config.INCLUDE_RAW && (webhook.includeRaw ?? true),
    mediaMode: webhook.mediaMode,
    inlineMediaMaxBytes: config.WEBHOOK_INLINE_MEDIA_MAX_BYTES
  }
}

type Dict = Record<string, unknown>

const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Where the messages of each event are in its `data`, as paths. The shape is decided by the event
// and never by walking the data: a key called `raw` or `media` elsewhere is somebody's content.
// A test ties this list to the event catalog, so an event added with a message in it fails there.
const MESSAGE_PATHS: Partial<Record<WaEventName, readonly (readonly string[])[]>> = {
  message: [[]],
  message_create: [[]],
  message_revoke_me: [[]],
  message_ciphertext: [[]],
  message_ciphertext_failed: [[]],
  media_uploaded: [[]],
  message_ack: [['message']],
  message_edit: [['message']],
  message_revoke_everyone: [['message'], ['revokedMessage']],
  contact_changed: [['message']],
  message_sent: [['message']],
  // The last message of a chat
  unread_count: [['lastMessage']],
  chat_removed: [['lastMessage']],
  chat_archived: [['chat', 'lastMessage']]
}
const BATCH_EVENT: WaEventName = 'message_batch'

export const MESSAGE_CARRYING_EVENTS: readonly string[] = [
  ...Object.keys(MESSAGE_PATHS),
  BATCH_EVENT
]

// A copy of `data` with `change` applied to what is at `path`; the same object when nothing is there
function changeAt(
  data: unknown,
  path: readonly string[],
  change: (message: Dict) => Dict
): unknown {
  if (!isDict(data)) return data
  const [key, ...rest] = path
  if (key === undefined) return change(data)
  const child = data[key]
  const changed = changeAt(child, rest, change)
  return changed === child ? data : { ...data, [key]: changed }
}

// Applies `change` to every message the event carries, on copies: the envelope is shared with the
// other subscribers of the bus (the sockets) and must stay as it is
function mapMessages(event: WaEventName, data: unknown, change: (message: Dict) => Dict): unknown {
  if (event === BATCH_EVENT) {
    if (!isDict(data) || !Array.isArray(data.messages)) return data
    return {
      ...data,
      messages: data.messages.map((item: unknown) => (isDict(item) ? change(item) : item))
    }
  }
  // A queued envelope names its event as free text: `constructor` must not find the one of Object
  const paths = Object.hasOwn(MESSAGE_PATHS, event) ? (MESSAGE_PATHS[event] ?? []) : []
  return paths.reduce((current, path) => changeAt(current, path, change), data)
}

function withoutKey(source: Dict, key: string): Dict {
  return Object.fromEntries(Object.entries(source).filter(([name]) => name !== key))
}

// Bytes a base64 text decodes to, without decoding it
export function base64Bytes(text: string): number {
  return Math.floor((text.length * 3) / 4) - base64Padding(text)
}

function shapeMedia(message: Dict, options: PayloadOptions): Dict {
  const media = message.media
  if (!isDict(media)) return message
  if (options.mediaMode === 'none') return withoutKey(message, 'media')
  const base64 = media.base64
  if (base64 === undefined) return message
  const keep =
    options.mediaMode === 'inline' &&
    typeof base64 === 'string' &&
    base64Bytes(base64) <= options.inlineMediaMaxBytes
  return keep ? message : { ...message, media: withoutKey(media, 'base64') }
}

// Only a message that arrives is worth downloading for a webhook: its acks, edits and revocations
// carry the same message again, and each would fetch the same file once more
const INLINE_MEDIA_EVENTS: readonly WaEventName[] = ['message', BATCH_EVENT]

// The ids of the messages of `event` whose file a webhook with `mediaMode: inline` could receive:
// they have a media block that does not carry the bytes yet and whose size is known and within the
// limit. A file of unknown size is not downloaded to find out; the receiver has its `downloadUrl`.
export function inlineMediaCandidates(event: EventEnvelope, maxBytes: number): string[] {
  const ids: string[] = []
  if (!INLINE_MEDIA_EVENTS.includes(event.event)) return ids
  mapMessages(event.event, event.data, message => {
    const { id, media } = message
    if (
      typeof id === 'string' &&
      isDict(media) &&
      media.base64 === undefined &&
      typeof media.size === 'number' &&
      media.size <= maxBytes
    ) {
      ids.push(id)
    }
    return message
  })
  return ids
}

// `inline` holds the bytes (base64) of the messages that were downloaded, by message id
function withDownloadedBytes(message: Dict, inline: ReadonlyMap<string, string> | undefined): Dict {
  const bytes = typeof message.id === 'string' ? inline?.get(message.id) : undefined
  return bytes !== undefined && isDict(message.media)
    ? { ...message, media: { ...message.media, base64: bytes } }
    : message
}

// The data is a DTO, so it is JSON; the schema of the queue says so, the event types do not
const asJson = (data: unknown): DeliveryEnvelope['data'] => data as DeliveryEnvelope['data']

// The event as one webhook receives it: `raw` only when the webhook includes it, and the media as
// its mode says. This never downloads: the bytes that were fetched for the event come in `inline`,
// and a webhook takes them only in `inline` mode and within its limit. It only takes away from what
// it is given, so it is applied again to a queued delivery, with what the webhook says by then.
export function shapeForWebhook(
  event: EventEnvelope | DeliveryEnvelope,
  options: PayloadOptions,
  inline?: ReadonlyMap<string, string>
): DeliveryEnvelope {
  // A queued envelope has a name and not the type of the catalog: an unknown one carries no message
  const data = mapMessages(event.event as WaEventName, event.data, message => {
    const shaped = shapeMedia(withDownloadedBytes(message, inline), options)
    return options.includeRaw ? shaped : withoutKey(shaped, 'raw')
  })
  return {
    id: event.id,
    event: event.event,
    sessionId: event.sessionId,
    seq: event.seq,
    timestamp: event.timestamp,
    data: asJson(data)
  }
}

// The events whose stored copy has nothing left to send: the credential in it is `[Redacted]`. The
// job in Redis carries the real one for the automatic retries; a manual retry starts from the
// stored copy, so it is refused for these.
export const REDACTED_EVENTS: readonly string[] = CREDENTIAL_EVENTS

// The copy kept in the database, which a manual retry starts from: a QR and a pairing code are
// credentials of a login that is open for a minute, and inline media can weigh megabytes. Neither
// belongs in a table that is kept for days; the job in Redis carries them.
export function redactForStorage(event: DeliveryEnvelope): DeliveryEnvelope {
  const name = event.event as WaEventName
  if (name === 'qr') return { ...event, data: { qr: REDACTED } }
  if (name === 'code') return { ...event, data: { code: REDACTED } }
  return withoutFiles(event) ?? event
}

// The envelope without the bytes of any file, which goes by its `downloadUrl` then; undefined when
// it carries none
export function withoutFiles(event: DeliveryEnvelope): DeliveryEnvelope | undefined {
  let found = false
  const data = mapMessages(event.event as WaEventName, event.data, message => {
    const media = message.media
    if (!isDict(media) || !('base64' in media)) return message
    found = true
    return { ...message, media: withoutKey(media, 'base64') }
  })
  return found ? { ...event, data: asJson(data) } : undefined
}
