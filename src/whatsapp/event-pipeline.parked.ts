import type { Redis } from 'ioredis'
import { z } from 'zod'

import { withTimeout } from '../common/lib/timeout.js'

import type { ClientEvent } from './whatsapp-client.port.js'

// The events about an incoming message that the graceful shutdown kept back. Only the message is
// stored in the database; these wait in Redis, in order, for the run that publishes it.
export interface ParkedFollowers {
  add(sessionId: string, messageId: string, event: ClientEvent): Promise<void>
  list(sessionId: string, messageId: string): Promise<ClientEvent[]>
  remove(sessionId: string, messageIds: string[]): Promise<void>
}

// Long enough for a gateway that stays down over a weekend; the lists carry message content, so they
// do not stay for ever
export const PARKED_TTL_S = 7 * 24 * 3600

// What `add` writes: an event that can follow a message, or one of the two events of the message
// itself. Only the shape is checked, the data types cannot be checked at run time.
const Parked = z.object({
  event: z.enum([
    'message',
    'message_create',
    'message_ack',
    'message_edit',
    'message_revoke_everyone',
    'message_revoke_me',
    'message_reaction'
  ]),
  data: z.record(z.string(), z.unknown())
})

const keyOf = (sessionId: string, messageId: string): string => `parked:${sessionId}:${messageId}`

function parse(entry: string): ClientEvent[] {
  try {
    const parsed = Parked.safeParse(JSON.parse(entry))
    return parsed.success ? [parsed.data as unknown as ClientEvent] : []
  } catch {
    return []
  }
}

export class RedisParkedFollowers implements ParkedFollowers {
  // `client` is asked on every command: it throws while Redis is not connected
  constructor(
    private readonly client: () => Redis,
    private readonly timeoutMs: number
  ) {}

  async add(sessionId: string, messageId: string, event: ClientEvent): Promise<void> {
    const key = keyOf(sessionId, messageId)
    const results = await withTimeout(
      this.client().multi().rpush(key, JSON.stringify(event)).expire(key, PARKED_TTL_S).exec(),
      this.timeoutMs,
      'redis rpush'
    )
    const refused = results?.find(([error]) => error !== null)?.[0]
    if (!results || refused) throw refused ?? new Error('the parked event was not written')
  }

  async list(sessionId: string, messageId: string): Promise<ClientEvent[]> {
    const entries = await withTimeout(
      this.client().lrange(keyOf(sessionId, messageId), 0, -1),
      this.timeoutMs,
      'redis lrange'
    )
    return entries.flatMap(parse)
  }

  async remove(sessionId: string, messageIds: string[]): Promise<void> {
    await withTimeout(
      this.client().del(...messageIds.map(id => keyOf(sessionId, id))),
      this.timeoutMs,
      'redis del'
    )
  }
}
