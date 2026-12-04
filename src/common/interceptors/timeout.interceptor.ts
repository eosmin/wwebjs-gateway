import {
  type CallHandler,
  type ExecutionContext,
  Inject,
  Injectable,
  type NestInterceptor
} from '@nestjs/common'
import { type Observable, TimeoutError, catchError, throwError, timeout } from 'rxjs'

import { APP_CONFIG } from '../../config/config.module.js'
import type { AppConfig } from '../../config/env.schema.js'
import { REQUIRED_SCOPE_KEY } from '../decorators/auth.decorators.js'
import { WhatsAppError } from '../errors.js'
import { requestLimitMs } from '../lib/call-limits.js'

// The calls that wait on WhatsApp enforce their own limits (WA_CALL_TIMEOUT_MS, the adapter's deadline
// for long calls, SEND_SYNC_TIMEOUT_MS) and answer with a precise error. This is the backstop behind
// all of them, so it waits a little longer than the longest: a call the adapter still allows (a group
// with many participants takes up to 120 s) is never cut short by a status that hides its outcome.
// A Redis that is down no longer reaches it: the send queue refuses at once (QUEUE_UNAVAILABLE).
const isSend = (context: ExecutionContext): boolean =>
  Reflect.getMetadata(REQUIRED_SCOPE_KEY, context.getHandler()) === 'send'

@Injectable()
export class TimeoutInterceptor implements NestInterceptor {
  private readonly limitMs: number

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.limitMs = requestLimitMs(config)
  }

  // The handler cannot be cancelled, so it keeps running after the answer: only the wait ends
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      // `first`: the wait for the answer, not the silence between the emissions of a stream
      timeout({ first: this.limitMs }),
      catchError((error: unknown) =>
        throwError(() => (error instanceof TimeoutError ? this.expired(context) : error))
      )
    )
  }

  // For a send the 504 must not read as "nothing happened": a caller that repeats it blindly could
  // deliver it twice
  private expired(context: ExecutionContext): WhatsAppError {
    const took = `The request took longer than ${this.limitMs} ms`
    if (!isSend(context)) {
      return new WhatsAppError('WHATSAPP_TIMEOUT', took, { timeoutMs: this.limitMs })
    }
    return new WhatsAppError(
      'WHATSAPP_TIMEOUT',
      `${took} and its outcome is unknown: it may still take effect. Check before repeating it; where the operation takes an Idempotency-Key, repeating with the same one is safe`,
      { timeoutMs: this.limitMs, queued: 'unknown' }
    )
  }
}
