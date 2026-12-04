import type { HttpAdapterHost } from '@nestjs/core'
import type { ThrottlerStorage } from '@nestjs/throttler'
import type { FastifyReply, FastifyRequest } from 'fastify'

import type { AppConfig } from '../config/env.schema.js'
import { DEFAULT_BODY_LIMIT_BYTES, SEND_ROUTES } from '../infra/logger/fastify-adapter.js'
import type { AuthService } from '../services/auth.service.js'

import { LargeBodyAuthHook } from './large-body-auth.hook.js'

// The classification of database errors has its own spec; here only what the hook does with it
jest.mock('../database/db-errors.js', () => ({
  isDatabaseUnavailable: (error: unknown) =>
    error instanceof Error && error.name === 'DatabaseDownError'
}))

type Hook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>

async function refuse(failure: Error): Promise<{ status: number; headers: Map<string, unknown> }> {
  let hook: Hook | undefined
  const host = {
    httpAdapter: {
      getInstance: () => ({
        addHook: (_name: string, added: Hook) => {
          hook = added
        }
      })
    }
  }
  const storage = { increment: () => Promise.resolve({ totalHits: 1, timeToExpire: 1 }) }
  const auth = { authenticate: () => Promise.reject(failure) }
  new LargeBodyAuthHook(
    host as unknown as HttpAdapterHost,
    auth as unknown as AuthService,
    storage as unknown as ThrottlerStorage,
    { TRUST_PROXY_HOPS: 0, RATE_LIMIT_MAX: 10, NODE_ENV: 'test' } as AppConfig
  ).onModuleInit()

  let status = 0
  const headers = new Map<string, unknown>()
  const reply = {
    header(name: string, value: unknown) {
      headers.set(name, value)
      return this
    },
    status(code: number) {
      status = code
      return this
    },
    send: () => Promise.resolve()
  }
  const request = {
    id: 'request-1',
    method: 'POST',
    raw: { socket: { remoteAddress: '192.0.2.1' } },
    headers: { 'content-length': String(DEFAULT_BODY_LIMIT_BYTES + 1), 'x-api-key': 'key' },
    routeOptions: { url: [...SEND_ROUTES][0] }
  }
  await hook?.(request as unknown as FastifyRequest, reply as unknown as FastifyReply)
  return { status, headers }
}

describe('LargeBodyAuthHook', () => {
  it('says when to retry a large send refused because the database is down', async () => {
    const down = Object.assign(new Error('down'), { name: 'DatabaseDownError' })

    const { status, headers } = await refuse(down)

    expect(status).toBe(503)
    expect(headers.get('retry-after')).toBe('5')
  })
})
