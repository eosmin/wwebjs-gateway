import { Inject, Injectable } from '@nestjs/common'

import { RedisService } from '../infra/redis/redis.service.js'

import { PolicyState } from './send-policy.state.js'

// How long Redis keeps the state of a session nobody touched. The rules look back 24 hours at most.
const STATE_TTL_SECONDS = 2 * 24 * 3600
// How long the unreachable flag of a chat lives when nothing clears it (TDD §6.8.1)
const UNREACHABLE_TTL_SECONDS = 30 * 24 * 3600
// Members of the per-session index read or deleted per Redis call
const INDEX_PAGE = 500

// The saved state exists but cannot be used: not JSON, or not the shape of a state. The service
// does not start from full budgets in that case.
export class UnreadablePolicyState extends Error {
  constructor(sessionId: string) {
    super(`The saved send policy state of session ${sessionId} is unreadable`)
    this.name = 'UnreadablePolicyState'
  }
}

export type HoldResult = 'added' | 'present' | 'full'

// Where the send policy keeps what it spent, so a restart does not hand out the budgets again. An
// abstract class so Nest can inject it and the unit tests can bring their own.
export abstract class PolicyStateStore {
  // Null when the session has no saved state; throws UnreadablePolicyState when it has one that cannot be read back
  abstract load(sessionId: string): Promise<PolicyState | null>
  abstract save(sessionId: string, state: PolicyState): Promise<void>
  // True when the chat was not flagged before: the moment `chat_unreachable` is published
  abstract flagUnreachable(sessionId: string, chatId: string): Promise<boolean>
  // True when the chat was flagged
  abstract clearUnreachable(sessionId: string, chatId: string): Promise<boolean>
  // The chats flagged now, at most `limit`, the oldest flag first
  abstract listUnreachable(sessionId: string, limit: number): Promise<string[]>
  // Remembers an incoming message the policy could not see, outside Postgres and without expiry.
  // `full` when the session already holds `limit` of them; one it already holds always fits.
  abstract holdOptOut(sessionId: string, member: string, limit: number): Promise<HoldResult>
  abstract listHeldOptOuts(sessionId: string): Promise<string[]>
  abstract releaseOptOuts(sessionId: string, members: string[]): Promise<void>
  // The session was deleted
  abstract delete(sessionId: string): Promise<void>
}

// The same shape the API enforces for a session id. Checked here too because the id goes into a
// key and into a SCAN pattern, where `*`, `?`, `[` and `:` mean something.
const SESSION_ID = /^[-_\w]{1,64}$/

export function checkSessionId(sessionId: string): string {
  if (!SESSION_ID.test(sessionId)) throw new RangeError('Not a valid session id')
  return sessionId
}

const stateKey = (sessionId: string): string => `policy:state:${checkSessionId(sessionId)}`
const flagKey = (sessionId: string, chatId: string): string =>
  `policy:unreachable:${checkSessionId(sessionId)}:${chatId}`
// The chats flagged in one session, scored by when their flag lapses: listing and deleting read
// this set instead of walking the keyspace of the (shared) Redis
const indexKey = (sessionId: string): string =>
  `policy:unreachable-index:${checkSessionId(sessionId)}`

// KEYS[1] flag, KEYS[2] index; ARGV[1] ttl seconds, ARGV[2] chat id. Flag and index entry change
// together. The score is when the flag lapses by the clock of Redis (its time plus the TTL the flag
// has left), so a flag that was already there keeps its real lapse time and the clock of this
// process does not matter. Answers 1 when the chat was not flagged before.
const FLAG_SCRIPT = `
local added = redis.call('SET', KEYS[1], '1', 'EX', ARGV[1], 'NX')
local t = redis.call('TIME')
local lapsesAt = t[1] * 1000 + math.floor(t[2] / 1000) + redis.call('PTTL', KEYS[1])
redis.call('ZADD', KEYS[2], lapsesAt, ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[1])
if added then return 1 end
return 0
`
// KEYS[1] flag, KEYS[2] index; ARGV[1] chat id. Answers 1 when the chat was flagged.
const CLEAR_SCRIPT = `
redis.call('ZREM', KEYS[2], ARGV[1])
return redis.call('DEL', KEYS[1])
`

const heldKey = (sessionId: string): string => `policy:held-optouts:${checkSessionId(sessionId)}`

// KEYS[1] set; ARGV[1] member, ARGV[2] limit. Answers 2 when added, 1 when it was there, and 0 when
// the set is full and lacks the member.
const HOLD_SCRIPT = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 1 end
if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('SADD', KEYS[1], ARGV[1])
return 2
`

@Injectable()
export class RedisPolicyStateStore extends PolicyStateStore {
  constructor(@Inject(RedisService) private readonly redis: RedisService) {
    super()
  }

  async load(sessionId: string): Promise<PolicyState | null> {
    const raw = await this.redis.client.get(stateKey(sessionId))
    if (raw === null) return null
    try {
      return PolicyState.parse(JSON.parse(raw))
    } catch {
      throw new UnreadablePolicyState(sessionId)
    }
  }

  async save(sessionId: string, state: PolicyState): Promise<void> {
    await this.redis.client.set(stateKey(sessionId), JSON.stringify(state), 'EX', STATE_TTL_SECONDS)
  }

  async flagUnreachable(sessionId: string, chatId: string): Promise<boolean> {
    const added = await this.redis.client.eval(
      FLAG_SCRIPT,
      2,
      flagKey(sessionId, chatId),
      indexKey(sessionId),
      String(UNREACHABLE_TTL_SECONDS),
      chatId
    )
    return added === 1
  }

  async clearUnreachable(sessionId: string, chatId: string): Promise<boolean> {
    const removed = await this.redis.client.eval(
      CLEAR_SCRIPT,
      2,
      flagKey(sessionId, chatId),
      indexKey(sessionId),
      chatId
    )
    return typeof removed === 'number' && removed > 0
  }

  async listUnreachable(sessionId: string, limit: number): Promise<string[]> {
    // Redis reads a stop index of -1 as "to the end"
    if (limit <= 0) return []
    const index = indexKey(sessionId)
    // A flag that lapsed on its own leaves its entry until it is dropped here
    const [seconds = '0', micros = '0'] = await this.redis.client.time()
    const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
    await this.redis.client.zremrangebyscore(index, '-inf', now)
    return this.redis.client.zrange(index, 0, String(limit - 1))
  }

  async holdOptOut(sessionId: string, member: string, limit: number): Promise<HoldResult> {
    this.requireConnection()
    const held = await this.redis.client.eval(
      HOLD_SCRIPT,
      1,
      heldKey(sessionId),
      member,
      String(limit)
    )
    if (held === 2) return 'added'
    return held === 1 ? 'present' : 'full'
  }

  listHeldOptOuts(sessionId: string): Promise<string[]> {
    return this.redis.client.smembers(heldKey(sessionId))
  }

  async releaseOptOuts(sessionId: string, members: string[]): Promise<void> {
    this.requireConnection()
    for (let from = 0; from < members.length; from += INDEX_PAGE) {
      await this.redis.client.srem(heldKey(sessionId), ...members.slice(from, from + INDEX_PAGE))
    }
  }

  // A disconnected client would keep the command of a held message in its offline queue: failing at
  // once keeps the stream moving and the queue bounded
  private requireConnection(): void {
    if (this.redis.client.status !== 'ready') throw new Error('redis is not connected')
  }

  async delete(sessionId: string): Promise<void> {
    const index = indexKey(sessionId)
    await this.redis.client.del(stateKey(sessionId), heldKey(sessionId))
    for (;;) {
      const chats = await this.redis.client.zrange(index, 0, String(INDEX_PAGE - 1))
      if (chats.length === 0) break
      await this.redis.client.del(...chats.map(chatId => flagKey(sessionId, chatId)))
      await this.redis.client.zrem(index, ...chats)
    }
    // The set is gone with its last member; a flag set meanwhile keeps its entry
  }
}
