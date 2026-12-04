import type { ExecutionContext } from '@nestjs/common'
import { NEVER, firstValueFrom, of, throwError } from 'rxjs'

import type { AppConfig } from '../../config/env.schema.js'
import { REQUIRED_SCOPE_KEY } from '../decorators/auth.decorators.js'

import { TimeoutInterceptor } from './timeout.interceptor.js'

const CONFIG = { WA_CALL_TIMEOUT_MS: 20, SEND_SYNC_TIMEOUT_MS: 50 } satisfies Partial<AppConfig>

describe('TimeoutInterceptor', () => {
  const interceptor = new TimeoutInterceptor(CONFIG as AppConfig)
  const handlerWithScope = (scope?: string): ExecutionContext => {
    const handler = (): void => undefined
    if (scope !== undefined) Reflect.defineMetadata(REQUIRED_SCOPE_KEY, scope, handler)
    return { getHandler: () => handler } as unknown as ExecutionContext
  }
  const context = handlerWithScope('read')

  afterEach(() => {
    jest.useRealTimers()
  })

  it('lets a handler that answers in time through', async () => {
    await expect(
      firstValueFrom(interceptor.intercept(context, { handle: () => of('done') }))
    ).resolves.toBe('done')
  })

  it('fails with WHATSAPP_TIMEOUT once the longest limit of the adapter plus the grace has passed', async () => {
    jest.useFakeTimers()
    const outcome = firstValueFrom(interceptor.intercept(context, { handle: () => NEVER }))
    const assertion = expect(outcome).rejects.toMatchObject({
      code: 'WHATSAPP_TIMEOUT',
      status: 504,
      details: { timeoutMs: 185_000 }
    })

    let settled = false
    void outcome.catch(() => (settled = true))
    await jest.advanceTimersByTimeAsync(184_999)
    expect(settled).toBe(false)
    await jest.advanceTimersByTimeAsync(1)

    await assertion
  })

  it('waits for a call longer than the long-call deadline when the configuration allows it', async () => {
    const slow = new TimeoutInterceptor({
      WA_CALL_TIMEOUT_MS: 300_000,
      SEND_SYNC_TIMEOUT_MS: 50
    } as AppConfig)
    jest.useFakeTimers()
    const outcome = firstValueFrom(slow.intercept(context, { handle: () => NEVER }))
    const assertion = expect(outcome).rejects.toMatchObject({ details: { timeoutMs: 305_000 } })

    await jest.advanceTimersByTimeAsync(305_000)

    await assertion
  })

  // The handler goes on after the 504: a caller that read it as "nothing happened" would send twice
  it('says that the outcome of a send is unknown, so the caller does not repeat it blindly', async () => {
    jest.useFakeTimers()
    const outcome = firstValueFrom(
      interceptor.intercept(handlerWithScope('send'), { handle: () => NEVER })
    )
    const assertion = expect(outcome).rejects.toMatchObject({
      code: 'WHATSAPP_TIMEOUT',
      // Not every send route takes the header, so the repeat is safe only where it does
      message: expect.stringContaining('where the operation takes an Idempotency-Key') as string,
      details: { queued: 'unknown' }
    })

    await jest.advanceTimersByTimeAsync(185_000)

    await assertion
  })

  it('passes any other failure on untouched', async () => {
    const failure = new Error('boom')

    await expect(
      firstValueFrom(interceptor.intercept(context, { handle: () => throwError(() => failure) }))
    ).rejects.toBe(failure)
  })
})
