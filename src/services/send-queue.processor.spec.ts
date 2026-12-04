import { FakeWhatsAppClient } from '../../tests/helpers/fake-whatsapp-client.js'
import { ConflictError } from '../common/errors.js'
import type { PolicyDecision, PolicyRule } from '../types/send-policy.dto.js'
import { runWaCall } from '../whatsapp/wa-call.js'
import * as waErrors from '../whatsapp/wa-errors.js'
import {
  WaChatNotFoundError,
  WaDisconnectedError,
  WaMappingError,
  WaOperationError,
  WaTimeoutError
} from '../whatsapp/wa-errors.js'

import type { SendJobData } from './send-queue.job.js'
import {
  SendJobDelayed,
  SendJobYield,
  SendJobProcessor,
  type SendJobDependencies,
  type SendJobHooks
} from './send-queue.processor.js'

const ALLOW: PolicyDecision = { decision: 'allow' }
const CHAT = '5215500000002@c.us'

const CONFIG: SendJobDependencies['config'] = {
  SEND_MIN_INTERVAL_MS: 0,
  SEND_JITTER_MS: 0,
  SEND_MAX_WAIT_MS: 300_000,
  SEND_NOT_READY_RETRY_MS: 50,
  HUMANIZE_MIN_REPLY_DELAY_MS: 0
}

const job = (overrides: Partial<SendJobData> = {}): SendJobData => ({
  sessionId: 's1',
  chatId: CHAT,
  content: { type: 'text', body: 'hola' },
  enqueuedAt: Date.now(),
  ...overrides
})

// What the queue throws once a job is in the delayed set
const LEFT = new Error('left the lane')

describe('SendJobProcessor', () => {
  let client: FakeWhatsAppClient
  let ready: boolean
  let admit: jest.MockedFunction<SendJobDependencies['policy']['admit']>
  let hooks: {
    recordBudgetSpent: jest.Mock
    markDispatched: jest.Mock
    clearDispatched: jest.Mock
    leaveLane: jest.Mock
  } & SendJobHooks
  let signal: AbortController

  const build = (config: Partial<SendJobDependencies['config']> = {}): SendJobProcessor =>
    new SendJobProcessor('s1', {
      config: { ...CONFIG, ...config },
      requireReady: () => {
        if (!ready) throw new ConflictError('SESSION_NOT_READY', 'not ready')
        return client
      },
      policy: { admit },
      random: () => 0.5
    })

  beforeEach(() => {
    client = new FakeWhatsAppClient('s1')
    ready = true
    admit = jest.fn<ReturnType<typeof admit>, Parameters<typeof admit>>().mockResolvedValue(ALLOW)
    hooks = {
      recordBudgetSpent: jest.fn().mockResolvedValue(undefined),
      markDispatched: jest.fn(),
      clearDispatched: jest.fn(),
      // The queue moves the job by throwing; resolving means it could not
      leaveLane: jest.fn().mockRejectedValue(LEFT)
    }
    signal = new AbortController()
  })

  const run = (processor: SendJobProcessor, data: SendJobData = job()) =>
    processor.run(data, hooks, signal.signal)

  describe('a plain send', () => {
    it('marks the dispatch, sends and reports the message', async () => {
      const result = await run(build())

      expect(result.outcome.ok).toBe(true)
      expect(result.hardFailure).toBe(false)
      expect(hooks.markDispatched).toHaveBeenCalledTimes(1)
      expect(client.callsOf('sendMessage')).toHaveLength(1)
      expect(admit.mock.calls[0]?.[0]).toMatchObject({
        sessionId: 's1',
        chatId: CHAT,
        body: 'hola'
      })
    })

    it('passes the caption of a media send to the policy as its body', async () => {
      const media = { type: 'media', media: { mimetype: 'image/png', data: 'AA==' } } as const
      await run(build(), job({ content: media, options: { caption: 'una foto' } }))

      expect(admit).toHaveBeenCalledWith(expect.objectContaining({ body: 'una foto' }))
    })

    it('turns an event start time back into a Date after the trip through Redis', async () => {
      const content = JSON.parse(
        JSON.stringify({ type: 'event', name: 'x', startTime: new Date(1_000) })
      ) as SendJobData['content']
      await run(build(), job({ content }))

      const [, sent] = client.callsOf('sendMessage')[0]?.args ?? []
      expect(sent).toEqual(expect.objectContaining({ startTime: new Date(1_000) }))
    })

    it('forwards a message through the port and reports success without a message', async () => {
      const result = await run(
        build(),
        job({ content: { type: 'forward', messageId: 'm-1' }, chatId: '5215500000009@c.us' })
      )

      expect(result).toEqual({ outcome: { ok: true }, hardFailure: false })
      expect(client.callsOf('forwardMessage')[0]?.args).toEqual(['m-1', '5215500000009@c.us'])
      expect(client.callsOf('sendMessage')).toHaveLength(0)
      expect(hooks.markDispatched).toHaveBeenCalledTimes(1)
    })

    it('posts to a channel with its own call, passing the caption and the mentions only', async () => {
      const channel = '120363000000000001@newsletter'
      const media = { type: 'media', media: { mimetype: 'image/png', data: 'AA==' } } as const
      const result = await run(
        build(),
        job({
          chatId: channel,
          content: media,
          options: { caption: 'Foto', mentions: [CHAT], linkPreview: true }
        })
      )

      expect(result.outcome.ok).toBe(true)
      expect(client.callsOf('sendMessage')).toHaveLength(0)
      expect(client.callsOf('sendChannelMessage')[0]?.args).toEqual([
        channel,
        media,
        { caption: 'Foto', mentions: [CHAT] }
      ])
      expect(hooks.markDispatched).toHaveBeenCalledTimes(1)
    })

    it('refuses content a channel cannot take, as a definite failure', async () => {
      const result = await run(
        build(),
        job({
          chatId: '120363000000000001@newsletter',
          content: { type: 'location', latitude: 1, longitude: 2 }
        })
      )

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } })
      expect(client.callsOf('sendChannelMessage')).toHaveLength(0)
    })

    it('ends a forward whose outcome is unknown as UNKNOWN_OUTCOME, marked first and never retried', async () => {
      const order: string[] = []
      hooks.markDispatched.mockImplementation(() => order.push('mark'))
      client.script('forwardMessage', () => {
        order.push('forward')
        throw new Error('page crashed')
      })
      const result = await run(build(), job({ content: { type: 'forward', messageId: 'm-1' } }))

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'UNKNOWN_OUTCOME' } })
      expect(result.hardFailure).toBe(true)
      expect(order).toEqual(['mark', 'forward'])
      expect(hooks.clearDispatched).not.toHaveBeenCalled()
    })

    it('reports a forward WhatsApp refused with its own code, as a hard failure', async () => {
      client.failNext('forwardMessage', new WaOperationError('forwardMessage', 'not allowed'))
      const result = await run(build(), job({ content: { type: 'forward', messageId: 'm-1' } }))

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'WHATSAPP_ERROR' } })
      expect(result.hardFailure).toBe(true)
    })

    it('counts an ack of -1 as a hard failure of a message that did go out', async () => {
      client.script('sendMessage', () => ({ ...client.sent[0], ack: -1 }) as never)
      const result = await run(build())

      expect(result.hardFailure).toBe(true)
    })
  })

  describe('a job that may have been sent already', () => {
    it('ends as UNKNOWN_OUTCOME without calling WhatsApp', async () => {
      const result = await run(build(), job({ dispatchedAt: Date.now() - 1000 }))

      expect(result).toMatchObject({
        outcome: { ok: false, error: { code: 'UNKNOWN_OUTCOME' } },
        // A stale mark is not a fault of WhatsApp: it must not feed the throttle or the breaker
        hardFailure: false
      })
      expect(client.callsOf('sendMessage')).toHaveLength(0)
      expect(admit).not.toHaveBeenCalled()
    })
  })

  describe('the send policy', () => {
    it('turns a rejection into a failure that names the rule', async () => {
      admit.mockResolvedValue({
        decision: 'reject',
        code: 'POLICY_BLOCKED',
        rule: 'cold_sends_disabled'
      })
      const result = await run(build())

      expect(result).toMatchObject({
        outcome: {
          ok: false,
          error: { code: 'POLICY_BLOCKED', details: { rule: 'cold_sends_disabled' } }
        },
        hardFailure: false
      })
      expect(client.callsOf('sendMessage')).toHaveLength(0)
    })

    it('waits out a delay in place and asks again, so the order of the queue holds', async () => {
      admit
        .mockResolvedValueOnce({ decision: 'delay', delayMs: 20, rule: 'session_per_minute' })
        .mockResolvedValueOnce(ALLOW)
      const result = await run(build())

      expect(result.outcome.ok).toBe(true)
      expect(admit).toHaveBeenCalledTimes(2)
    })
  })

  describe('the budgets of the policy', () => {
    const spending = (at: number): void => {
      admit.mockImplementationOnce(intent => {
        intent.onSpent?.(at)
        return Promise.resolve(ALLOW)
      })
    }

    it('records what the admission spent, and hands it back on a retry', async () => {
      spending(1_000)
      client.failNext('sendMessage', new WaDisconnectedError('sendMessage', false))

      const result = await run(build({ SEND_NOT_READY_RETRY_MS: 1 }))

      expect(result.outcome.ok).toBe(true)
      expect(hooks.recordBudgetSpent.mock.calls).toEqual([[1_000]])
      expect(admit.mock.calls.map(call => call[0].spentAt)).toEqual([undefined, 1_000])
    })

    it('hands back what an earlier run of the job spent', async () => {
      await run(build(), job({ budgetSpentAt: 2_000 }))

      expect(admit.mock.calls[0]?.[0].spentAt).toBe(2_000)
      expect(hooks.recordBudgetSpent).not.toHaveBeenCalled()
    })

    it('sends an accepted message even when what it spent cannot be written', async () => {
      spending(1_000)
      hooks.recordBudgetSpent.mockRejectedValue(new Error('redis'))

      const result = await run(build())

      expect(result.outcome.ok).toBe(true)
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })
  })

  describe('a cold send held by the policy', () => {
    const held = async (rule: PolicyRule, delayMs: number): Promise<SendJobDelayed> => {
      admit.mockResolvedValueOnce({ decision: 'delay', delayMs, rule })

      const error = await run(build(), job({ waitedMs: 1000 })).catch((thrown: unknown) => thrown)

      expect(error).toBeInstanceOf(SendJobDelayed)
      expect(error).toMatchObject({ delayMs })
      expect(client.callsOf('sendMessage')).toHaveLength(0)
      expect(hooks.markDispatched).not.toHaveBeenCalled()
      return error as SendJobDelayed // reason: asserted above
    }

    it('leaves the lane instead of waiting out the cold gap, with the time it will wait', async () => {
      // The clock does not move: the time of the run itself adds nothing to what is counted
      jest.useFakeTimers({ doNotFake: ['hrtime', 'nextTick', 'setImmediate'] })
      try {
        const { waitedMs } = await held('cold_send_gap', 60_000)

        expect(waitedMs).toBe(61_000)
      } finally {
        jest.useRealTimers()
      }
    })

    // Quiet hours are exempt from SEND_POLICY_MAX_WAIT_MS: counting the night as waited would end
    // the send at the first other delay of the morning
    it('does not count the hold of quiet hours as time waited', async () => {
      const { waitedMs } = await held('quiet_hours', 8 * 3_600_000)

      expect(waitedMs).toBeGreaterThanOrEqual(1000)
      expect(waitedMs).toBeLessThan(2000)
    })

    it.each(['per_chat_interval', 'per_chat_per_minute'] as const)(
      'leaves the lane for a long wait of one chat (%s), and counts it as waited',
      async rule => {
        admit.mockResolvedValueOnce({ decision: 'delay', delayMs: 5001, rule })

        await expect(run(build(), job({ waitedMs: 1000 }))).rejects.toBe(LEFT)

        const [delayMs, waitedMs] = hooks.leaveLane.mock.calls[0] as [number, number]
        expect(delayMs).toBe(5001)
        expect(waitedMs).toBeGreaterThanOrEqual(6001)
        expect(waitedMs).toBeLessThan(7001)
        expect(client.callsOf('sendMessage')).toHaveLength(0)
      }
    )

    // A Redis that refuses the move must not fail a reply that only had to wait
    it('waits in the lane when the job cannot be moved out of it', async () => {
      admit.mockResolvedValue({ decision: 'delay', delayMs: 60_000, rule: 'per_chat_interval' })
      hooks.leaveLane.mockResolvedValue(undefined)

      const pending = run(build()).catch((error: unknown) => error)
      await new Promise(resolve => setTimeout(resolve, 10))
      signal.abort()

      expect(await pending).toBeInstanceOf(SendJobYield)
      expect(hooks.leaveLane).toHaveBeenCalledTimes(1)
    })

    it.each(['session_per_minute', 'per_chat_interval', 'per_chat_per_minute'] as const)(
      'keeps the lane for a short wait (%s)',
      async rule => {
        admit
          .mockResolvedValueOnce({ decision: 'delay', delayMs: 20, rule })
          .mockResolvedValueOnce(ALLOW)

        const result = await run(build())

        expect(result.outcome.ok).toBe(true)
        expect(admit).toHaveBeenCalledTimes(2)
        expect(hooks.leaveLane).not.toHaveBeenCalled()
      }
    )

    // A budget of the session holds every send, so leaving the lane would free nobody
    it.each(['session_per_minute', 'session_per_hour', 'session_per_day'] as const)(
      'keeps the lane for a long wait of the whole session (%s)',
      async rule => {
        admit.mockResolvedValue({ decision: 'delay', delayMs: 60_000, rule })

        const pending = run(build()).catch((error: unknown) => error)
        await new Promise(resolve => setTimeout(resolve, 10))
        signal.abort()

        expect(await pending).toBeInstanceOf(SendJobYield)
      }
    )
  })

  describe('a session that is not ready', () => {
    it('waits until it is ready and then sends', async () => {
      ready = false
      setTimeout(() => (ready = true), 80)
      const result = await run(build())

      expect(result.outcome.ok).toBe(true)
    })

    it('gives up with SESSION_NOT_READY once the session has been missing for SEND_MAX_WAIT_MS', async () => {
      jest.useFakeTimers()
      try {
        ready = false
        const pending = run(build({ SEND_MAX_WAIT_MS: 100 }))
        await jest.advanceTimersByTimeAsync(99)
        expect(hooks.markDispatched).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(51)
        const result = await pending

        expect(result.outcome).toMatchObject({ ok: false, error: { code: 'SESSION_NOT_READY' } })
        expect(result.hardFailure).toBe(false)
      } finally {
        jest.useRealTimers()
      }
    })

    it('does not fail a job queued long ago, or held for hours, when the session blinks', async () => {
      ready = false
      setTimeout(() => (ready = true), 80)
      // Queued far longer ago than SEND_MAX_WAIT_MS, as a cold send held by quiet hours is
      const result = await run(
        build({ SEND_MAX_WAIT_MS: 1000 }),
        job({ enqueuedAt: Date.now() - 6 * 3_600_000, waitedMs: 6 * 3_600_000 })
      )

      expect(result.outcome.ok).toBe(true)
    })

    it('fails with NOT_FOUND when the session no longer exists', async () => {
      const { NotFoundError } = await import('../common/errors.js')
      const processor = new SendJobProcessor('s1', {
        config: CONFIG,
        requireReady: () => {
          throw new NotFoundError('NOT_FOUND', 'gone')
        },
        policy: { admit }
      })
      const result = await processor.run(job(), hooks, signal.signal)

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    })
  })

  describe('errors from the send', () => {
    it('retries a failure proven to be before the dispatch and clears the mark', async () => {
      client.failNext('sendMessage', new WaDisconnectedError('sendMessage', false))
      const result = await run(build())

      expect(result.outcome.ok).toBe(true)
      expect(hooks.clearDispatched).toHaveBeenCalledTimes(1)
      expect(client.callsOf('sendMessage')).toHaveLength(2)
    })

    it('stops retrying a pre-dispatch failure once SEND_MAX_WAIT_MS has passed since the first one', async () => {
      jest.useFakeTimers()
      try {
        client.failNext('sendMessage', new WaTimeoutError('sendMessage', false), 50)
        const pending = run(build({ SEND_MAX_WAIT_MS: 100 }))
        await jest.advanceTimersByTimeAsync(40)
        expect(client.callsOf('sendMessage').length).toBeGreaterThan(0)
        await jest.advanceTimersByTimeAsync(200)
        const result = await pending

        expect(result.outcome).toMatchObject({ ok: false, error: { code: 'WHATSAPP_TIMEOUT' } })
        // Several tries, not one: a job queued long ago still gets its budget of retries
        expect(client.callsOf('sendMessage').length).toBeGreaterThan(1)
      } finally {
        jest.useRealTimers()
      }
    })

    // Every error the adapter can raise needs a decision here: did the message possibly leave? A new
    // class in wa-errors.ts fails the coverage test below until it gets a row.
    const SEND_OUTCOMES = {
      WaDisconnectedError: {
        make: () => new WaDisconnectedError('sendMessage', true),
        code: 'UNKNOWN_OUTCOME'
      },
      WaTimeoutError: {
        make: () => new WaTimeoutError('sendMessage', true),
        code: 'UNKNOWN_OUTCOME'
      },
      // Also what the patched Client.sendMessage raises when its Node code or the page fails after the message was added
      WaMappingError: { make: () => new WaMappingError('sendMessage'), code: 'UNKNOWN_OUTCOME' },
      // Includes a chat that does not exist: nothing was sent
      WaOperationError: {
        make: () => new WaOperationError('sendMessage', 'rejected'),
        code: 'WHATSAPP_ERROR'
      },
      // Raised only by the adapter's chatById, which no send uses (sendMessage looks the chat up in the
      // page and answers null, which is a WaOperationError). Were it raised, nothing was sent, so
      // afterDispatch would fail the job with CHAT_NOT_FOUND and not with UNKNOWN_OUTCOME
      WaChatNotFoundError: { make: undefined, code: undefined },
      // Raised inside the adapter and always translated by runWaCall; it never reaches a worker
      MapperFailure: { make: undefined, code: undefined },
      // Raised only by `initialize`, before any browser runs; no send can meet it
      WaProfileLockedError: { make: undefined, code: undefined },
      // Raised only by `initialize`, when the page loaded and the saved login never connected; no send can meet it
      WaAuthStalledError: { make: undefined, code: undefined }
    } as const

    it('has a decided send outcome for every error class of wa-errors.ts', () => {
      const classes = Object.entries(waErrors)
        .filter(([, value]) => typeof value === 'function' && value.prototype instanceof Error)
        .map(([name]) => name)

      expect(classes.sort()).toEqual(Object.keys(SEND_OUTCOMES).sort())
    })

    it.each(
      Object.entries(SEND_OUTCOMES).flatMap(([name, row]) =>
        row.make === undefined ? [] : [[name, row.make, row.code] as const]
      )
    )('ends %s as %s after the dispatch, never retried', async (_name, make, code) => {
      client.failNext('sendMessage', make())
      const result = await run(build())

      expect(result).toMatchObject({ outcome: { ok: false, error: { code } }, hardFailure: true })
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })

    it('ends a chat the page does not have as CHAT_NOT_FOUND, not as an unknown outcome', async () => {
      client.script('sendMessage', () => {
        throw new WaChatNotFoundError('sendMessage')
      })
      const result = await run(build())

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'CHAT_NOT_FOUND' } })
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })

    // The whole chain: the marker the patched library sets, translated by the real runWaCall
    it('ends a library failure marked as after the dispatch as UNKNOWN_OUTCOME, sent once', async () => {
      const marked = Object.assign(new Error('x is undefined'), { afterDispatch: true })
      client.script('sendMessage', () =>
        runWaCall('sendMessage', 1000, () => Promise.reject(marked))
      )
      const result = await run(build())

      expect(result).toMatchObject({
        outcome: { ok: false, error: { code: 'UNKNOWN_OUTCOME' } },
        hardFailure: true
      })
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })

    it('treats an error nobody expected after the dispatch as an unknown outcome', async () => {
      client.script('sendMessage', () => {
        throw new TypeError('boom')
      })
      const result = await run(build())

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'UNKNOWN_OUTCOME' } })
    })

    it('reports a failure WhatsApp gave as a hard failure with its own code', async () => {
      client.failNext('sendMessage', new WaOperationError('sendMessage', 'rejected'))
      const result = await run(build())

      expect(result).toMatchObject({
        outcome: { ok: false, error: { code: 'WHATSAPP_ERROR' } },
        hardFailure: true
      })
    })

    it('lets a failure of the queue itself reach the worker instead of reporting a send', async () => {
      hooks.markDispatched.mockRejectedValue(new Error('redis down'))

      await expect(run(build())).rejects.toThrow('redis down')
      expect(client.callsOf('sendMessage')).toHaveLength(0)
    })
  })

  describe('a Redis with no memory left for the dispatch mark', () => {
    const noMemory = (): Error =>
      Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), {
        name: 'ReplyError'
      })

    it('waits and marks again instead of failing a send that was accepted', async () => {
      hooks.markDispatched.mockRejectedValueOnce(noMemory())

      const result = await run(
        build({ SEND_NOT_READY_RETRY_MS: 5 }),
        job({ humanize: { typing: 1, markSeenFirst: true } })
      )

      expect(result.outcome.ok).toBe(true)
      expect(hooks.markDispatched).toHaveBeenCalledTimes(2)
      expect(client.callsOf('sendMessage')).toHaveLength(1)
      // Only the mark is repeated: the budgets are spent once and the recipient sees one typing
      expect(admit).toHaveBeenCalledTimes(1)
      expect(client.callsOf('sendSeen')).toHaveLength(1)
    })

    it('waits too when it refuses to take the mark back after a failure before the dispatch', async () => {
      client.failNext('sendMessage', new WaDisconnectedError('sendMessage', false))
      hooks.clearDispatched.mockRejectedValueOnce(noMemory())

      const result = await run(build({ SEND_NOT_READY_RETRY_MS: 5 }))

      expect(result.outcome.ok).toBe(true)
      expect(hooks.clearDispatched).toHaveBeenCalledTimes(2)
      expect(client.callsOf('sendMessage')).toHaveLength(2)
    })

    it('gives up after SEND_MAX_WAIT_MS, saying that nothing was sent', async () => {
      hooks.markDispatched.mockRejectedValue(noMemory())

      const result = await run(build({ SEND_NOT_READY_RETRY_MS: 5, SEND_MAX_WAIT_MS: 20 }))

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'QUEUE_UNAVAILABLE' } })
      expect(result.hardFailure).toBe(false)
      expect(client.callsOf('sendMessage')).toHaveLength(0)
    })
  })

  describe('a failure before the dispatch mark', () => {
    it('retries a typing failure even when it says it was dispatched, because no message was', async () => {
      client.failNext('sendChatState', new WaTimeoutError('sendChatState', true))
      const pending = run(build(), job({ humanize: { typing: 30 } }))
      const result = await pending

      expect(result.outcome.ok).toBe(true)
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })

    it('reports a typing failure of WhatsApp as a failure, never as UNKNOWN_OUTCOME', async () => {
      client.failNext('sendChatState', new WaOperationError('sendChatState', 'no'))
      const result = await run(build(), job({ humanize: { typing: 30 } }))

      expect(result.outcome).toMatchObject({ ok: false, error: { code: 'WHATSAPP_ERROR' } })
      expect(client.callsOf('sendMessage')).toHaveLength(0)
    })
  })

  describe('retrying a failure proven to be before the dispatch', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it('waits SEND_NOT_READY_RETRY_MS first, so a broken client is not hammered', async () => {
      client.failNext('sendMessage', new WaDisconnectedError('sendMessage', false))
      const pending = run(build())
      await jest.advanceTimersByTimeAsync(49)
      expect(client.callsOf('sendMessage')).toHaveLength(1)
      await jest.advanceTimersByTimeAsync(1)
      await pending
      expect(client.callsOf('sendMessage')).toHaveLength(2)
    })
  })

  describe('pacing', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it('keeps SEND_MIN_INTERVAL_MS plus the jitter between two sends of the session', async () => {
      const processor = build({ SEND_MIN_INTERVAL_MS: 1000, SEND_JITTER_MS: 400 })
      await run(processor)

      const second = run(processor)
      await jest.advanceTimersByTimeAsync(1199)
      expect(client.callsOf('sendMessage')).toHaveLength(1)
      await jest.advanceTimersByTimeAsync(1)
      await second
      expect(client.callsOf('sendMessage')).toHaveLength(2)
    })
  })

  describe('humanize', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it('marks the chat as seen, types for the given time, clears the state and then sends', async () => {
      const pending = run(build(), job({ humanize: { typing: 1500, markSeenFirst: true } }))
      await jest.advanceTimersByTimeAsync(1500)
      await pending

      expect(client.calls.map(call => call.method)).toEqual([
        'sendSeen',
        'sendChatState',
        'sendChatState',
        'sendMessage'
      ])
      expect(client.callsOf('sendChatState').map(call => call.args[1])).toEqual(['typing', 'clear'])
    })

    it('records instead of typing, and renews a long state every 20 s', async () => {
      const pending = run(build(), job({ humanize: { typing: 45_000, recording: true } }))
      await jest.advanceTimersByTimeAsync(45_000)
      await pending

      expect(client.callsOf('sendChatState').map(call => call.args[1])).toEqual([
        'recording',
        'recording',
        'recording',
        'clear'
      ])
    })

    it('waits at least HUMANIZE_MIN_REPLY_DELAY_MS before a reply', async () => {
      const pending = run(
        build({ HUMANIZE_MIN_REPLY_DELAY_MS: 1500 }),
        job({ humanize: { typing: 100 } })
      )
      await jest.advanceTimersByTimeAsync(1499)
      expect(client.callsOf('sendMessage')).toHaveLength(0)
      await jest.advanceTimersByTimeAsync(1)
      await pending
      expect(client.callsOf('sendMessage')).toHaveLength(1)
    })

    it('replaces HUMANIZE_MIN_REPLY_DELAY_MS with the minimum pause of the job, shorter or longer', async () => {
      const shorter = run(
        build({ HUMANIZE_MIN_REPLY_DELAY_MS: 1500 }),
        job({ humanize: { typing: 100, minReplyDelayMs: 300 } })
      )
      await jest.advanceTimersByTimeAsync(299)
      expect(client.callsOf('sendMessage')).toHaveLength(0)
      await jest.advanceTimersByTimeAsync(1)
      await shorter
      expect(client.callsOf('sendMessage')).toHaveLength(1)

      const longer = run(
        build({ HUMANIZE_MIN_REPLY_DELAY_MS: 1500 }),
        job({ humanize: { typing: 100, minReplyDelayMs: 3000 } })
      )
      await jest.advanceTimersByTimeAsync(2999)
      expect(client.callsOf('sendMessage')).toHaveLength(1)
      await jest.advanceTimersByTimeAsync(1)
      await longer
      expect(client.callsOf('sendMessage')).toHaveLength(2)
    })

    it('still sends when marking the chat as seen fails', async () => {
      client.failNext('sendSeen', new WaOperationError('sendSeen', 'no'))
      const pending = run(build(), job({ humanize: { typing: 0, markSeenFirst: true } }))
      await jest.advanceTimersByTimeAsync(1)
      const result = await pending

      expect(result.outcome.ok).toBe(true)
    })

    it('clears the typing state when the wait is interrupted by a shutdown', async () => {
      const pending = run(build(), job({ humanize: { typing: 5000 } }))
      const outcome = expect(pending).rejects.toBeInstanceOf(SendJobYield)
      await jest.advanceTimersByTimeAsync(100)
      signal.abort()
      await outcome

      expect(client.callsOf('sendChatState').map(call => call.args[1])).toEqual(['typing', 'clear'])
      expect(client.callsOf('sendMessage')).toHaveLength(0)
    })
  })

  describe('a shutdown while the job waits', () => {
    it('yields with the time already waited, so the job goes back to the queue', async () => {
      ready = false
      const pending = run(build(), job({ waitedMs: 1000 }))
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error
      )
      signal.abort()

      const error = await outcome
      expect(error).toBeInstanceOf(SendJobYield)
      expect((error as SendJobYield).waitedMs).toBeGreaterThanOrEqual(1000)
    })
  })
})
