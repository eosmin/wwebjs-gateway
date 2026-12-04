import { BadRequestException, Body, Controller, Get, Logger, Post } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { ZodSerializationException, ZodValidationPipe, createZodDto } from 'nestjs-zod'
import { z } from 'zod'

import { APP_CONFIG } from '../../config/config.module.js'
import type { AppConfig } from '../../config/env.schema.js'
import { createFastifyAdapter } from '../../infra/logger/fastify-adapter.js'
import { ConflictError, InternalError, ServiceBusyError, WhatsAppError } from '../errors.js'

import { AllExceptionsFilter, type ErrorBody } from './all-exceptions.filter.js'

// The predicate has its own spec (it needs Prisma, which only src/database imports): here it only
// has to turn what it accepts into the 503 of the contract
jest.mock('../../database/db-errors.js', () => ({
  isDatabaseUnavailable: (error: unknown): boolean =>
    error instanceof Error && error.message.startsWith("Can't reach database")
}))

class SendDto extends createZodDto(z.strictObject({ phone: z.string().min(5) })) {}

@Controller('probe')
class ProbeController {
  @Get('app-error')
  appError(): never {
    throw new ConflictError('SESSION_NOT_READY', undefined, { sessionId: 'shop', state: 'QR' })
  }

  @Get('busy')
  busy(): never {
    throw new ServiceBusyError('SEND_QUEUE_FULL', 7, true, undefined, { scope: 'session' })
  }

  @Get('unavailable')
  unavailable(): never {
    throw new ServiceBusyError('QUEUE_UNAVAILABLE', 5, true)
  }

  @Get('database-down')
  databaseDown(): never {
    throw new Error("Can't reach database server at 10.0.0.5:5432")
  }

  @Get('database-constraint')
  databaseConstraint(): never {
    throw new Error('Unique constraint failed on 10.0.0.5')
  }

  @Get('whatsapp')
  whatsapp(): never {
    throw new WhatsAppError('WHATSAPP_TIMEOUT', 'getChats timed out after 60000 ms')
  }

  @Get('internal-app-error')
  internalAppError(): never {
    throw new InternalError('INTERNAL', 'pool exhausted at 10.0.0.5')
  }

  @Get('zod')
  zod(): never {
    z.strictObject({ phone: z.string().min(5), text: z.string() }).parse({
      phone: '1',
      extra: true
    })
    throw new Error('unreachable')
  }

  @Get('serialization')
  serialization(): never {
    const result = z.object({ isEnterprise: z.boolean() }).safeParse({ pushname: 'Secret Name' })
    if (result.success) throw new Error('unreachable')
    throw new ZodSerializationException(result.error)
  }

  @Get('serialization-union')
  serializationUnion(): never {
    const result = z
      .object({
        contact: z.union([z.object({ phone: z.string() }), z.object({ lid: z.string() })])
      })
      .safeParse({ contact: { pushname: 'Secret Name' } })
    if (result.success) throw new Error('unreachable')
    throw new ZodSerializationException(result.error)
  }

  @Get('serialization-list')
  serializationList(): never {
    const item = z.union([
      z.object({ id: z.string(), a: z.string() }),
      z.object({ id: z.string(), b: z.string() })
    ])
    const result = z.object({ items: z.array(item) }).safeParse({
      items: Array.from({ length: 30 }, () => ({}))
    })
    if (result.success) throw new Error('unreachable')
    throw new ZodSerializationException(result.error)
  }

  @Get('http-exception')
  httpException(): never {
    throw new BadRequestException('bad shape')
  }

  @Get('unexpected')
  unexpected(): never {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432')
  }

  @Post('validated')
  validated(@Body(new ZodValidationPipe()) _body: SendDto): { ok: true } {
    return { ok: true }
  }

  @Post('body')
  body(): { ok: true } {
    return { ok: true }
  }
}

describe('AllExceptionsFilter', () => {
  let app: NestFastifyApplication

  async function bootstrap(nodeEnv: AppConfig['NODE_ENV']): Promise<void> {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [
        { provide: APP_CONFIG, useValue: { NODE_ENV: nodeEnv } satisfies Partial<AppConfig> },
        { provide: APP_FILTER, useClass: AllExceptionsFilter }
      ]
    }).compile()
    app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter())
    app.useLogger(false)
    await app.init()
    await app.getHttpAdapter().getInstance().ready()
  }

  afterEach(async () => {
    jest.restoreAllMocks()
    await app.close()
  })

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers })

  describe('in development', () => {
    beforeEach(async () => {
      await bootstrap('development')
    })

    it('answers an AppError with its status, code, message and details', async () => {
      const response = await get('/probe/app-error', { 'x-request-id': 'trace-1' })

      expect(response.statusCode).toBe(409)
      expect(response.json<ErrorBody>()).toEqual({
        error: {
          code: 'SESSION_NOT_READY',
          message: expect.stringContaining('not connected to WhatsApp') as string,
          details: { sessionId: 'shop', state: 'QR' },
          requestId: 'trace-1'
        }
      })
    })

    it('puts the request id in the response header and the body alike', async () => {
      const response = await get('/probe/app-error')

      const { requestId } = response.json<ErrorBody>().error
      expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/)
      expect(response.headers['x-request-id']).toBe(requestId)
    })

    it('sends Retry-After with a refusal because the gateway is full or a dependency is down', async () => {
      const response = await get('/probe/busy')

      expect(response.statusCode).toBe(429)
      expect(response.headers['retry-after']).toBe('7')
      expect(response.json<ErrorBody>().error).toMatchObject({
        code: 'SEND_QUEUE_FULL',
        details: { scope: 'session' }
      })
    })

    it('sends Retry-After with 503 QUEUE_UNAVAILABLE too', async () => {
      const response = await get('/probe/unavailable')

      expect(response.statusCode).toBe(503)
      expect(response.headers['retry-after']).toBe('5')
    })

    it('answers 503 DATABASE_UNAVAILABLE with Retry-After when Postgres cannot be reached', async () => {
      const response = await get('/probe/database-down')

      expect(response.statusCode).toBe(503)
      expect(response.headers['retry-after']).toBe('5')
      const { error } = response.json<ErrorBody>()
      expect(error.code).toBe('DATABASE_UNAVAILABLE')
      expect(error.message).not.toContain('10.0.0.5')
    })

    it('logs a summary once for an outage, never the error with the address of the server', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      try {
        await get('/probe/database-down')
        await get('/probe/database-down')

        expect(logged).toHaveBeenCalledTimes(1)
        expect(String(logged.mock.calls[0]?.[0])).not.toContain('10.0.0.5')
      } finally {
        logged.mockRestore()
      }
    })

    it('keeps a database error that waiting does not cure as an internal error', async () => {
      const response = await get('/probe/database-constraint')

      expect(response.statusCode).toBe(500)
      expect(response.json<ErrorBody>().error.code).toBe('INTERNAL')
      expect(response.headers['retry-after']).toBeUndefined()
    })

    it('sends no Retry-After with an error that is not a refusal of that kind', async () => {
      const response = await get('/probe/app-error')

      expect(response.headers['retry-after']).toBeUndefined()
    })

    it('omits details when the error has none', async () => {
      const response = await get('/probe/whatsapp')

      expect(response.statusCode).toBe(504)
      expect(response.json<ErrorBody>().error).not.toHaveProperty('details')
    })

    it('logs the fields a response broke its schema at, never their values', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      // restored by the afterEach below even when an expect fails

      const response = await get('/probe/serialization')

      expect(response.statusCode).toBe(500)
      const lines = logged.mock.calls.map(call => String(call[0]))
      expect(lines).toContain('A response failed its schema at: isEnterprise [invalid_type]')
      expect(lines.join(' ')).not.toContain('Secret Name')
    })

    // A union reports one issue that holds those of every branch: its path alone says nothing
    it('names the fields inside a union a response failed', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

      await get('/probe/serialization-union')

      const lines = logged.mock.calls.map(call => String(call[0]))
      expect(lines).toContain(
        'A response failed its schema at: contact.phone [invalid_type], contact.lid [invalid_type]'
      )
      expect(lines.join(' ')).not.toContain('Secret Name')
    })

    it('writes each field once and a bounded number of them', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

      await get('/probe/serialization-list')

      const line = logged.mock.calls.map(call => String(call[0])).find(l => l.includes('schema at'))
      expect(line?.match(/items\.0\.id /g)).toHaveLength(1)
      expect(line?.match(/\[invalid_type\]/g)).toHaveLength(20)
      expect(line).toMatch(/and 70 more$/)
    })

    it('treats a ZodError nobody mapped as a failure of the gateway, not of the caller', async () => {
      const response = await get('/probe/zod')

      expect(response.statusCode).toBe(500)
      expect(response.json<ErrorBody>().error.code).toBe('INTERNAL')
    })

    it('answers a body the Zod pipe refuses with VALIDATION_ERROR and the tree of issues', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/probe/validated',
        payload: { phone: '1', extra: true }
      })

      expect(response.statusCode).toBe(400)
      expect(response.json<ErrorBody>().error).toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'The request does not match the expected shape',
        details: {
          errors: [expect.any(String)],
          properties: { phone: { errors: [expect.any(String)] } }
        }
      })
    })

    it('keeps the submitted values out of the validation details', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/probe/validated',
        payload: { phone: 'ab', extra: 'secret-1' }
      })

      expect(response.statusCode).toBe(400)
      expect(response.body).not.toContain('secret-1')
    })

    it('maps the exceptions Nest raises on its own', async () => {
      const unknownRoute = await get('/probe/nope')
      const badRequest = await get('/probe/http-exception')

      expect(unknownRoute.statusCode).toBe(404)
      expect(unknownRoute.json<ErrorBody>().error.code).toBe('NOT_FOUND')
      expect(badRequest.json<ErrorBody>().error).toMatchObject({
        code: 'VALIDATION_ERROR',
        message: 'bad shape'
      })
    })

    it.each([
      ['GET', '/v1/hooks/inbound/ERRTOKEN'],
      ['PUT', '/v1/hooks/inbound/ERRTOKEN'],
      ['DELETE', '/v1/hooks/inbound/ERRTOKEN'],
      ['OPTIONS', '/v1/hooks/inbound/ERRTOKEN'],
      ['POST', '/v1/hooks/inbound/ERRTOKEN/'],
      ['POST', '/v1/hooks/inbound/ERRTOKEN/extra'],
      ['GET', '/v1/hooks/inbound/ERRTOKEN%4aA1/nope']
    ])('keeps the token of an inbound path out of the 404 of %s %s', async (method, url) => {
      const response = await app.inject({ method: method as 'GET', url })

      expect(response.statusCode).toBe(404)
      expect(response.body).not.toContain('ERRTOKEN')
      expect(response.json<ErrorBody>().error.code).toBe('NOT_FOUND')
    })

    it('keeps the status of an error Fastify raises before routing', async () => {
      const malformed = await app.inject({
        method: 'POST',
        url: '/probe/body',
        headers: { 'content-type': 'application/json' },
        payload: '{"broken"'
      })
      const unsupported = await app.inject({
        method: 'POST',
        url: '/probe/body',
        headers: { 'content-type': 'application/x-unknown' },
        payload: 'x'
      })

      expect(malformed.statusCode).toBe(400)
      expect(malformed.json<ErrorBody>().error.code).toBe('VALIDATION_ERROR')
      expect(unsupported.statusCode).toBe(415)
      expect(unsupported.json<ErrorBody>().error.requestId).toBeTruthy()
    })

    it('shows the message of an unexpected failure', async () => {
      const response = await get('/probe/unexpected')

      expect(response.statusCode).toBe(500)
      expect(response.json<ErrorBody>().error).toMatchObject({
        code: 'INTERNAL',
        message: 'connect ECONNREFUSED 10.0.0.5:5432'
      })
    })
  })

  describe('in production', () => {
    beforeEach(async () => {
      await bootstrap('production')
    })

    it('hides the message of an unexpected failure', async () => {
      const response = await get('/probe/unexpected')

      expect(response.statusCode).toBe(500)
      expect(response.json<ErrorBody>().error).toMatchObject({
        code: 'INTERNAL',
        message: 'Internal server error'
      })
      expect(response.body).not.toContain('ECONNREFUSED')
    })

    it('hides the message and the details of an INTERNAL AppError', async () => {
      const response = await get('/probe/internal-app-error')

      expect(response.json<ErrorBody>().error.message).toBe('Internal server error')
      expect(response.body).not.toContain('10.0.0.5')
    })

    it('still shows the message of an error meant for the caller', async () => {
      const response = await get('/probe/app-error')

      expect(response.json<ErrorBody>().error.details).toEqual({ sessionId: 'shop', state: 'QR' })
    })
  })
})
