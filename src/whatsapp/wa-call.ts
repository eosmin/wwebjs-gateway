import { AppError, WhatsAppError } from '../common/errors.js'
import { withTimeout } from '../common/lib/timeout.js'

import {
  MapperFailure,
  WaChatNotFoundError,
  WaDisconnectedError,
  WaMappingError,
  WaOperationError,
  WaTimeoutError
} from './wa-errors.js'

// What the adapter wraps around every call to whatsapp-web.js. It knows nothing of the library, so it
// runs in unit tests without a browser.

// The messages Puppeteer and WhatsApp Web give when the browser, the page or the frame a call ran in
// is gone. `pupPage` is undefined or null until `initialize()` has created it.
const PUPPETEER_FAILURE_PATTERNS: readonly RegExp[] = [
  /Execution context was destroyed/i,
  /Target closed/i,
  /Session closed/i,
  /Browser has disconnected/i,
  /Browser is not connected/i,
  /Connection closed/i,
  /Navigating frame was detached/i,
  /Attempted to use detached Frame/i,
  /Page crashed/i,
  /Cannot read properties of (?:undefined|null) \(reading '(?:evaluate|isConnected|close|goto)'\)/
]
// `ProtocolError` is not here: it also covers harmless answers such as "No node with given id"
const PUPPETEER_ERROR_NAMES: ReadonlySet<string> = new Set(['TargetCloseError'])

// wwebjs throws strings ('auth timeout') as well as errors
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : ''
}

// True for the failures that mean the browser side of a session died, whatever call hit them. The
// process-level guard uses it to tell such a rejection from a bug of ours.
export function isPuppeteerFailure(error: unknown): boolean {
  if (error instanceof Error && PUPPETEER_ERROR_NAMES.has(error.name)) return true
  const message = messageOf(error)
  return PUPPETEER_FAILURE_PATTERNS.some(pattern => pattern.test(message))
}

// The wait of `Client.initialize` that gives up (a Puppeteer TimeoutError from `waitForFunction`): it
// covers both a page that never loaded and a connection that never left its opening state, which the
// caller tells apart by looking at the page
export const isPageWaitTimeout = (error: unknown): boolean =>
  error instanceof Error && error.name === 'TimeoutError' && /Waiting failed/i.test(error.message)

// The patch of `Client.sendMessage` marks a failure of the library's own Node code that ran after the
// page had sent the message. An error from before that point, or from the page, is never marked, and
// the marker belongs to that patch alone: nothing else may set it.
export const failedAfterDispatch = (error: unknown): error is Error & { afterDispatch: true } =>
  error instanceof Error && 'afterDispatch' in error && error.afterDispatch === true

const isTimeout = (error: unknown): boolean =>
  error instanceof WhatsAppError && error.code === 'WHATSAPP_TIMEOUT'

// The message of a library error can carry chat ids, phone numbers or page text, and this error
// reaches API clients and webhooks: only a fixed message leaves. The caller gets the original
// through `onFailure` to log what it deems safe.
function translate(operation: string, error: unknown): Error {
  if (
    error instanceof WaChatNotFoundError ||
    error instanceof WaDisconnectedError ||
    error instanceof WaTimeoutError ||
    error instanceof WaOperationError ||
    error instanceof WaMappingError
  ) {
    return error
  }
  if (error instanceof MapperFailure || failedAfterDispatch(error)) {
    return new WaMappingError(operation, `${operation}: the result could not be read`)
  }
  if (isTimeout(error)) return new WaTimeoutError(operation, true, `${operation} timed out`)
  if (isPuppeteerFailure(error)) {
    return new WaDisconnectedError(operation, true, `${operation}: the browser went away`)
  }
  return new WaOperationError(operation, `${operation} failed`)
}

// A stable name for the family of a failure, for the log and for the person reading it
export type CauseCode =
  | 'TIMEOUT'
  | 'BROWSER_GONE'
  | 'MAPPING'
  | 'AFTER_DISPATCH'
  | 'CHAT_NOT_FOUND'
  | 'GATEWAY_ERROR'
  | 'PAGE_ERROR'
  | 'UNKNOWN'

export interface Cause {
  code: CauseCode
  kind: string
  message: string
}

const MAX_CAUSE_MESSAGE_LENGTH = 200
const MAX_SCANNED_LENGTH = 2000

// A message of the library can name a chat, a number or a QR string, and the line goes to the log:
// ids and long digit runs are masked, so are long opaque tokens, and the length is capped
export function sanitize(message: string): string {
  return (
    // The patterns run on a bounded input: a long run without spaces cannot make them slow
    message
      .slice(0, MAX_SCANNED_LENGTH)
      .replace(/[^\s@]+@(?:c\.us|g\.us|s\.whatsapp\.net|lid|newsletter|broadcast)\b/g, '[id]')
      // A token mixes letters and digits; a name of a module or a class (letters only) is what is being diagnosed
      .replace(/[A-Za-z0-9+/=_-]{24,}/g, token =>
        /\d/.test(token) && /[A-Za-z]/.test(token) ? '[redacted]' : token
      )
      // The build of WhatsApp Web ("2.3000.1054303363", always "2.<4 digits>.") is not the number of a person: it is kept
      // A number written with spaces or dashes ("+52 55 1234 5678", "55-1234-5678") is masked as a whole
      .replace(/(?<!\d)(?<!\b2\.)(?<!\b2\.\d{4}\.)(?!2\.\d{4}\.\d)\+?\(?\d[\d\s().-]{6,}\d/g, '#')
      .replace(/(?<!\d)(?<!\b2\.\d{4}\.)\d{7,}/g, '#')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_CAUSE_MESSAGE_LENGTH)
  )
}

// The error to describe: our wrappers carry the original as `cause` (one level, never followed again,
// so a cause that points back at its wrapper cannot loop)
function original(error: unknown): unknown {
  const wrapped = error instanceof MapperFailure || failedAfterDispatch(error)
  return wrapped && error.cause !== undefined && error.cause !== error ? error.cause : error
}

// What went wrong, for the log: the original message and type (the error given to the caller carries a
// fixed text), under a code that does not change with the wording of the library. Never serializes
// the error: a wwebjs object holds the page.
export function describeCause(error: unknown): Cause {
  const source = original(error)
  const kind = source instanceof Error ? source.name : typeof source
  const message = sanitize(messageOf(source))
  if (error instanceof MapperFailure) return { code: 'MAPPING', kind, message }
  if (failedAfterDispatch(error)) return { code: 'AFTER_DISPATCH', kind, message }
  if (error instanceof WaChatNotFoundError) return { code: 'CHAT_NOT_FOUND', kind, message }
  if (error instanceof AppError) {
    return { code: isTimeout(error) ? 'TIMEOUT' : 'GATEWAY_ERROR', kind, message }
  }
  if (isPuppeteerFailure(error)) return { code: 'BROWSER_GONE', kind, message }
  if (error instanceof Error || typeof error === 'string')
    return { code: 'PAGE_ERROR', kind, message }
  return { code: 'UNKNOWN', kind, message }
}

// One call into the library, for the metrics: the operation is a name of ours, and `failure` is set
// only when the call failed
export interface WaCallObservation {
  operation: string
  seconds: number
  failure?: CauseCode
}

// A failure the patch of whatsapp-web.js raises when WhatsApp Web changed under it (`[signature]` a
// function it no longer exports, `[lazy-module]` a module no bundle loaded). The target is a name
// the patch wrote, never a text of the page, and anything else is `other`, so a series stays bounded.
export interface DriftError {
  kind: 'signature' | 'lazy_module'
  target: string
}

// Puppeteer can put "Evaluation failed: " and the name of the error in front of what the page threw
const DRIFT_PREFIX = /^(?:Evaluation failed: )?(?:\w*Error: )?\[(signature|lazy-module)\] (\S+)/
const DRIFT_TARGET = /^[A-Za-z][\w$]{0,79}(?:\.[\w$]{1,80})?$/

export function driftOf(error: unknown): DriftError | undefined {
  const source = original(error)
  if (!(source instanceof Error) && typeof source !== 'string') return undefined
  const match = DRIFT_PREFIX.exec(messageOf(source))
  if (!match) return undefined
  const [, kind, target = ''] = match
  return {
    kind: kind === 'signature' ? 'signature' : 'lazy_module',
    target: DRIFT_TARGET.test(target) ? target : 'other'
  }
}

// Runs a mapper of ours: whatever it throws becomes a MapperFailure, which is not WhatsApp Web failing
export function mapping<T>(map: () => T): T {
  try {
    return map()
  } catch (error: unknown) {
    throw new MapperFailure(error)
  }
}

// Runs `call` with a deadline and turns whatever it throws into one of the three errors of the port.
// The call is in flight by the time it fails, so every error it raises says `dispatched: true`; the
// readiness check that comes before, which never reaches WhatsApp, is `notReady`.
export async function runWaCall<T>(
  operation: string,
  timeoutMs: number,
  call: () => Promise<T>,
  onFailure?: (error: unknown) => void
): Promise<T> {
  try {
    // `call()` runs inside the try so that a synchronous throw is translated too
    return await withTimeout(call(), timeoutMs, operation)
  } catch (error: unknown) {
    onFailure?.(error)
    throw translate(operation, error)
  }
}

// The error of a call made while the session is not connected: nothing was sent
export const notReady = (operation: string): WaDisconnectedError =>
  new WaDisconnectedError(operation, false, `${operation}: the session is not connected`)
