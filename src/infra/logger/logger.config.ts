import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import type { Params } from 'nestjs-pino'
import type { Options } from 'pino-http'

import type { AppConfig } from '../../config/env.schema.js'

import {
  loggableError,
  loggableRequest,
  loggableResponse,
  loggableValue,
  REDACTED,
  scrubText
} from './redaction.js'

// An id from the caller is kept only when it is short and plain, so it cannot forge log lines
const REQUEST_ID_PATTERN = /^[\w.-]{1,128}$/
export const REQUEST_ID_HEADER = 'x-request-id'

export function resolveRequestId(header: string | string[] | undefined): string {
  const candidate = Array.isArray(header) ? header[0] : header
  return candidate !== undefined && REQUEST_ID_PATTERN.test(candidate) ? candidate : randomUUID()
}

// Used when pino-http runs outside Fastify. Fastify numbers requests itself, so there the id comes from
// createFastifyAdapter and the x-request-id response header is the request-id interceptor's job.
export function generateRequestId(req: IncomingMessage, res: ServerResponse): string {
  const id = resolveRequestId(req.headers[REQUEST_ID_HEADER])
  res.setHeader(REQUEST_ID_HEADER, id)
  return id
}

// pino copies the `message` of whatever is under `err` into `msg` when the call has no text of its
// own, after every hook and formatter: the text is given here instead, and for what is not an error
// it says nothing of it
function textOfError(first: unknown): string | undefined {
  if (typeof first !== 'object' || first === null || !('err' in first)) return undefined
  const { err } = first
  if (typeof err !== 'object' || err === null || !('message' in err)) return undefined
  if (!(err instanceof Error)) return REDACTED
  const logged = loggableValue(err) as { message?: unknown }
  return typeof logged.message === 'string' ? logged.message : REDACTED
}

// The merge object of a log call. `req`, `res` and `err` are still the live request, response and error
// here (the serializers run after this), so they are left to the serializers. The bindings of a
// `child()` logger bypass this, so a secret must never be passed as a binding.
function redactFields({
  req,
  res,
  err,
  ...rest
}: Record<string, unknown>): Record<string, unknown> {
  const redacted = loggableValue(rest)
  return { ...(typeof redacted === 'object' ? redacted : {}), req, res, err }
}

// pino-pretty is a development dependency: the production image does not have it, and a transport
// that names a missing module ends the logger thread with an error that hides every log line
const nodeRequire = createRequire(join(process.cwd(), 'package.json'))
export function isPrettyAvailable(): boolean {
  try {
    nodeRequire.resolve('pino-pretty')
    return true
  } catch {
    return false
  }
}

export function buildPinoHttpOptions(
  config: Pick<AppConfig, 'LOG_LEVEL' | 'NODE_ENV'>,
  prettyAvailable: () => boolean = isPrettyAvailable
): Options {
  return {
    level: config.LOG_LEVEL,
    genReqId: generateRequestId,
    // pino-http hands these the request, response and error already serialized. Each keeps only
    // what is listed: the path without its query (the inbound hook token in it is scrubbed), a few
    // headers, and the fields of an error with its message scrubbed
    serializers: {
      req: loggableRequest,
      res: loggableResponse,
      err: loggableError
    },
    formatters: { log: redactFields },
    hooks: {
      // The message and its printf arguments, which the formatters never see. An Error as first
      // argument becomes `{ err }` plus its scrubbed message, since pino would copy the raw message
      // into `msg` after this hook.
      logMethod(inputArgs, method) {
        const [first, ...rest] = inputArgs
        const merge = first instanceof Error ? { err: first } : first
        const [second, ...others] = rest
        const text = second === undefined ? textOfError(merge) : second
        const values = text === undefined ? [] : [text, ...others]
        const scrubbed =
          typeof merge === 'string'
            ? [scrubText(merge), ...rest.map(loggableValue)]
            : [merge, ...values.map(loggableValue)]
        return method.apply(this, scrubbed as typeof inputArgs)
      }
    },
    ...(config.NODE_ENV === 'development' &&
      prettyAvailable() && { transport: { target: 'pino-pretty' } })
  }
}

export function buildLoggerParams(
  config: Pick<AppConfig, 'LOG_LEVEL' | 'NODE_ENV'>,
  prettyAvailable?: () => boolean
): Params {
  return { pinoHttp: buildPinoHttpOptions(config, prettyAvailable) }
}
