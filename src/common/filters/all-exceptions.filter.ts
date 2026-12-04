import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Inject,
  Logger
} from '@nestjs/common'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { ZodSerializationException, ZodValidationException } from 'nestjs-zod'
import { z } from 'zod'

import { APP_CONFIG } from '../../config/config.module.js'
import type { AppConfig } from '../../config/env.schema.js'
import { isDatabaseUnavailable } from '../../database/db-errors.js'
import { REQUEST_ID_HEADER } from '../../infra/logger/logger.config.js'
import { scrubInboundToken } from '../../infra/logger/redaction.js'
import { AppError, ErrorCode, ServiceBusyError } from '../errors.js'
import { LogThrottle } from '../lib/log-throttle.js'
import { leafIssues } from '../lib/zod-issues.js'

// The body of every error response (TDD §6.11)
export interface ErrorBody {
  error: {
    code: ErrorCode
    message: string
    details?: Readonly<Record<string, unknown>>
    requestId: string
  }
}

interface DescribedError {
  status: number
  code: ErrorCode
  message: string
  details?: Readonly<Record<string, unknown>>
}

const INTERNAL_MESSAGE = 'Internal server error'
const DATABASE_UNAVAILABLE_MESSAGE = 'The database cannot be reached; repeat the request shortly'
// What a client waits before it repeats a request refused because Postgres is down
const DATABASE_RETRY_AFTER_SECONDS = 5
const DATABASE_LOG_INTERVAL_MS = 30_000
const LOGGED_FIELDS = 20
const FIRST_CLIENT_ERROR = 400
const FIRST_SERVER_ERROR = 500

// The statuses Nest and Fastify raise on their own (unknown route, malformed body, ...); any other
// 4xx keeps its status and is reported as a request the gateway could not accept
const CODE_BY_STATUS: Readonly<Partial<Record<number, ErrorCode>>> = {
  [HttpStatus.BAD_REQUEST]: ErrorCode.VALIDATION_ERROR,
  [HttpStatus.UNAUTHORIZED]: ErrorCode.UNAUTHORIZED,
  [HttpStatus.FORBIDDEN]: ErrorCode.FORBIDDEN,
  [HttpStatus.NOT_FOUND]: ErrorCode.NOT_FOUND,
  [HttpStatus.PAYLOAD_TOO_LARGE]: ErrorCode.PAYLOAD_TOO_LARGE,
  [HttpStatus.TOO_MANY_REQUESTS]: ErrorCode.RATE_LIMITED
}

// Fastify's own errors (body too large, unsupported media type) carry a statusCode but are not HttpExceptions
function clientErrorStatus(exception: unknown): number | undefined {
  if (typeof exception !== 'object' || exception === null || !('statusCode' in exception)) {
    return undefined
  }
  const { statusCode } = exception
  return typeof statusCode === 'number' &&
    statusCode >= FIRST_CLIENT_ERROR &&
    statusCode < FIRST_SERVER_ERROR
    ? statusCode
    : undefined
}

// The message of an error the framework raised can echo the request URL (`Cannot GET /v1/hooks/inbound/<token>/x`),
// and the token of an inbound hook is a credential: it is scrubbed here as in the logs
function errorMessage(exception: unknown): string {
  return exception instanceof Error ? scrubInboundToken(exception.message) : INTERNAL_MESSAGE
}

// Whatever was thrown, as the status and the error of the contract. An error that is the gateway's own
// fault (5xx that is not an AppError with a message of its own) never leaks its message in production.
export function describeException(exception: unknown, hideInternal: boolean): DescribedError {
  if (exception instanceof AppError) {
    const hidden = hideInternal && exception.code === ErrorCode.INTERNAL
    return {
      status: exception.status,
      code: exception.code,
      message: hidden ? INTERNAL_MESSAGE : exception.message,
      ...(exception.details !== undefined && !hidden && { details: exception.details })
    }
  }
  // A bad request body, query or params, caught by the global ZodValidationPipe
  if (exception instanceof ZodValidationException) {
    const zodError = exception.getZodError()
    return {
      status: HttpStatus.BAD_REQUEST,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'The request does not match the expected shape',
      ...(zodError instanceof z.ZodError && { details: z.treeifyError(zodError) })
    }
  }
  // The message of a Prisma error carries the query, the file and the address of the server: never sent
  if (isDatabaseUnavailable(exception)) {
    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      code: ErrorCode.DATABASE_UNAVAILABLE,
      message: DATABASE_UNAVAILABLE_MESSAGE
    }
  }
  const status =
    exception instanceof HttpException ? exception.getStatus() : clientErrorStatus(exception)
  if (status !== undefined && status >= FIRST_CLIENT_ERROR && status < FIRST_SERVER_ERROR) {
    return {
      status,
      code: CODE_BY_STATUS[status] ?? ErrorCode.VALIDATION_ERROR,
      message: errorMessage(exception)
    }
  }
  return {
    status: status !== undefined && status >= FIRST_SERVER_ERROR ? status : FIRST_SERVER_ERROR,
    code: ErrorCode.INTERNAL,
    message: hideInternal ? INTERNAL_MESSAGE : errorMessage(exception)
  }
}

// The Retry-After of an error response, for the filter and for whatever answers before it
export function retryAfterSecondsOf(exception: unknown, code: ErrorCode): number | undefined {
  if (exception instanceof ServiceBusyError) return exception.retryAfterSeconds
  return code === ErrorCode.DATABASE_UNAVAILABLE ? DATABASE_RETRY_AFTER_SECONDS : undefined
}

// Where a response broke its schema: the paths and issue codes, never the values (they are personal data)
function failedSchemaFields(exception: unknown): string | undefined {
  if (!(exception instanceof ZodSerializationException)) return undefined
  const zodError = exception.getZodError()
  if (!(zodError instanceof z.ZodError)) return undefined
  // Once each (the branches of a union repeat them) and only so many: one response can fail in
  // every item of a long list
  const fields = [
    ...new Set(
      leafIssues(zodError).map(issue => `${issue.path.join('.') || '(root)'} [${issue.code}]`)
    )
  ]
  const more = fields.length - LOGGED_FIELDS
  const shown = fields.slice(0, LOGGED_FIELDS).join(', ')
  return more > 0 ? `${shown} and ${more} more` : shown
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name)
  // An outage fails every request that reaches the database: one line per interval says so
  private readonly databaseDown = new LogThrottle(DATABASE_LOG_INTERVAL_MS)

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp()
    const request = http.getRequest<FastifyRequest>()
    const reply = http.getResponse<FastifyReply>()
    const { status, ...error } = describeException(exception, this.config.NODE_ENV === 'production')
    if (error.code === ErrorCode.DATABASE_UNAVAILABLE) {
      // The Prisma message carries the query and the address of the server: a summary, not the error
      const line = this.databaseDown.next()
      if (line !== undefined) {
        const more = line.suppressed === 0 ? '' : ` (${line.suppressed} more since the last line)`
        this.logger.error(`The database cannot be reached; requests are refused with 503${more}`)
      }
    } else if (status >= FIRST_SERVER_ERROR) {
      this.logger.error(exception)
      const fields = failedSchemaFields(exception)
      if (fields !== undefined) this.logger.error(`A response failed its schema at: ${fields}`)
    }
    const body: ErrorBody = { error: { ...error, requestId: request.id } }
    void reply.header(REQUEST_ID_HEADER, request.id)
    const retryAfter = retryAfterSecondsOf(exception, error.code)
    if (retryAfter !== undefined) void reply.header('retry-after', String(retryAfter))
    void reply.status(status).send(body)
  }
}
