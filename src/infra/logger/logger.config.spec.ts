import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Writable } from 'node:stream'

import { pino } from 'pino'
import { pinoHttp } from 'pino-http'

import { buildLoggerParams, buildPinoHttpOptions, resolveRequestId } from './logger.config.js'
import { REDACTED } from './redaction.js'

describe('resolveRequestId', () => {
  it('keeps a plain id from the caller', () => {
    expect(resolveRequestId('req-123.abc_DEF')).toBe('req-123.abc_DEF')
    expect(resolveRequestId(['first', 'second'])).toBe('first')
  })

  it.each([undefined, '', 'has space', 'line\nbreak', 'x'.repeat(129), '{"a":1}'])(
    'generates a UUID instead of %j',
    header => {
      expect(resolveRequestId(header)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/)
    }
  )
})

describe('buildLoggerParams', () => {
  it('sets the level and uses pino-pretty only in development', () => {
    const production = buildLoggerParams({ LOG_LEVEL: 'warn', NODE_ENV: 'production' })
    const development = buildLoggerParams({ LOG_LEVEL: 'debug', NODE_ENV: 'development' })

    expect(production.pinoHttp).toMatchObject({ level: 'warn' })
    expect(production.pinoHttp).not.toHaveProperty('transport')
    expect(development.pinoHttp).toHaveProperty('transport.target', 'pino-pretty')
  })

  // The compose stack runs the production image with NODE_ENV=development from .env.example, and
  // that image has no dev dependencies: a transport for a missing module kills the logger thread
  it('writes JSON in development when pino-pretty is not installed', () => {
    const development = buildLoggerParams(
      { LOG_LEVEL: 'debug', NODE_ENV: 'development' },
      () => false
    )

    expect(development.pinoHttp).not.toHaveProperty('transport')
  })
})

describe('a request logged with the configured options', () => {
  let server: Server
  const lines: Record<string, unknown>[] = []

  beforeAll(async () => {
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          lines.push(JSON.parse(line) as Record<string, unknown>)
        }
        done()
      }
    })
    const logger = pinoHttp(buildPinoHttpOptions({ LOG_LEVEL: 'info', NODE_ENV: 'test' }), sink)
    server = createServer((req, res) => {
      logger(req, res)
      class Delivery {
        constructor(readonly secret = 'classsecret') {}
      }
      req.log.info(
        {
          webhook: { url: 'https://example.com', secret: 'whsec_123' },
          qr: '2@qrdata',
          pairingCode: 'PAIRCODE1',
          body: 'hello private message',
          delivery: new Delivery(),
          media: Buffer.from('credentialbytes')
        },
        'delivering'
      )
      req.log.warn('retry with token=abc999 and Bearer msgbearer')
      req.log.error(
        {
          err: new Error('failed token=abc123 for Bearer sometoken', {
            cause: new Error('apikey: wgk_causekey')
          })
        },
        'send failed'
      )
      res.setHeader('set-cookie', 'sid=abc')
      res.end('ok')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  })

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve))
  })

  it('never writes credentials, secrets or QR strings', async () => {
    const { port } = server.address() as AddressInfo
    const response = await fetch(
      `http://127.0.0.1:${port}/v1/hooks/inbound/INBOUNDTOKEN123?token=qtok&page=2`,
      {
        headers: {
          'x-api-key': 'wgk_supersecret',
          authorization: 'Bearer abc',
          'proxy-authorization': 'PROXYAUTH',
          'x-auth-token': 'XAUTHTOKEN',
          'x-webhook-signature': 'SIGVALUE',
          cookie: 'sid=xyz',
          'x-request-id': 'trace-1'
        }
      }
    )
    await response.text()
    await new Promise(resolve => setTimeout(resolve, 20))

    const output = JSON.stringify(lines)
    for (const leaked of [
      'wgk_supersecret',
      'Bearer abc',
      'sid=xyz',
      'sid=abc',
      'whsec_123',
      '2@qrdata',
      'INBOUNDTOKEN123',
      'qtok',
      'PROXYAUTH',
      'XAUTHTOKEN',
      'SIGVALUE',
      'PAIRCODE1',
      'hello private message',
      'classsecret',
      'credentialbytes',
      'abc123',
      'sometoken',
      'wgk_causekey',
      'abc999',
      'msgbearer'
    ]) {
      expect(output).not.toContain(leaked)
    }
    expect(response.headers.get('x-request-id')).toBe('trace-1')
    const delivering = lines.find(line => line['msg'] === 'delivering')
    expect(delivering).toMatchObject({ req: { id: 'trace-1' }, qr: REDACTED })
    // Not on the list of loggable fields, so nothing under it is written
    expect(delivering).not.toHaveProperty('webhook')
    const completed = lines.find(line => line['msg'] === 'request completed')
    expect(completed).toMatchObject({
      req: {
        url: `/v1/hooks/inbound/${REDACTED}?${REDACTED}`,
        headers: { 'x-api-key': REDACTED, authorization: REDACTED, cookie: REDACTED }
      }
    })
    expect(completed).toMatchObject({ res: { statusCode: 200 } })
    const failed = lines.find(line => line['msg'] === 'send failed')
    expect(failed).toMatchObject({ err: { type: 'Error' } })
  })

  // A token, a search text or a phone number can travel in any query parameter, under any name,
  // and a referer repeats the URL of another page with its query
  it('writes no query string, and only the headers on the list', async () => {
    const { port } = server.address() as AddressInfo
    const before = lines.length
    const response = await fetch(
      `http://127.0.0.1:${port}/v1/sessions/a/messages/search?query=SEARCHWORDS&x=QUERYTOKEN&QUERYNAME`,
      {
        headers: {
          referer: 'http://example.com/page?y=REFERERVALUE',
          'idempotency-key': 'IDEMVALUE',
          'x-custom': 'CUSTOMVALUE',
          'user-agent': 'probe-agent'
        }
      }
    )
    await response.text()
    const completed = await completedSince(before)

    const output = JSON.stringify(lines.slice(before))
    for (const leaked of [
      'SEARCHWORDS',
      'QUERYTOKEN',
      'QUERYNAME',
      'REFERERVALUE',
      'IDEMVALUE',
      'CUSTOMVALUE'
    ]) {
      expect(output).not.toContain(leaked)
    }
    expect(completed).toMatchObject({
      req: {
        method: 'GET',
        url: `/v1/sessions/a/messages/search?${REDACTED}`,
        headers: { 'user-agent': 'probe-agent' }
      }
    })
    expect(completed['req']).not.toHaveProperty('query')
    expect(completed['req']).not.toHaveProperty('params')
  })

  async function completedSince(before: number): Promise<Record<string, unknown>> {
    // The completed-request line is written after the response ends
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const line = lines.slice(before).find(entry => entry['msg'] === 'request completed')
      if (line !== undefined) return line
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('the request was not logged')
  }

  it.each([
    ['/v1/hooks/inbound/ENCTOKEN%4aA1/send', 'ENCTOKEN'],
    ['/v1/hooks/inbound/%4aENCTOKENB2/send', 'ENCTOKENB2'],
    ['/v1/%68ooks/inbound/ENCTOKENC3?page=2', 'ENCTOKENC3']
  ])('never writes a token sent percent-encoded: %s', async (path, leaked) => {
    const { port } = server.address() as AddressInfo
    const before = lines.length
    const response = await fetch(`http://127.0.0.1:${port}${path}`)
    await response.text()
    await completedSince(before)

    const output = JSON.stringify(lines.slice(before))
    expect(output).not.toContain(leaked)
    expect(output).toContain(REDACTED)
  })
})

describe('logging outside a request', () => {
  function capture() {
    const lines: Record<string, unknown>[] = []
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>)
        done()
      }
    })
    return {
      lines,
      logger: pino(buildPinoHttpOptions({ LOG_LEVEL: 'info', NODE_ENV: 'test' }), sink)
    }
  }

  it('scrubs the objects a printf-style call interpolates', () => {
    const { lines, logger } = capture()

    logger.info('a %s b %j', 'x', { password: 'hunter2', t: 'Bearer zzz' })
    logger.info('%o', { apiKey: 'K2' })

    const output = JSON.stringify(lines)
    for (const leaked of ['hunter2', 'zzz', 'K2']) expect(output).not.toContain(leaked)
  })

  it('scrubs the message an Error argument becomes', () => {
    const { lines, logger } = capture()

    logger.error(new Error('boom token=abc123'))

    expect(JSON.stringify(lines)).not.toContain('abc123')
    expect(lines[0]).toMatchObject({ err: { type: 'Error' } })
  })
})

// A message object is logged only through a list of safe fields: a content field is kept out
// whatever it is called, today or after WhatsApp Web adds a new one (TDD §11)
describe.each<[string, (sink: Writable) => Log]>([
  ['pino', (sink: Writable) => pino(options(), sink)],
  // The logger of the application: pino-http hands the serializers the error already serialized
  ['pino-http', (sink: Writable) => pinoHttp(options(), sink).logger]
])('logging a message object through %s', (_kind, build) => {
  function capture() {
    const lines: Record<string, unknown>[] = []
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>)
        done()
      }
    })
    return { lines, logger: build(sink) }
  }

  const message = {
    id: 'true_5215500000000@c.us_MSGID',
    chatId: '5215500000000@c.us',
    from: '5215500000000@c.us',
    notifyName: 'PERSONNAME',
    body: 'BODYTEXT',
    messageBody: 'MESSAGEBODYTEXT',
    content: 'CONTENTTEXT',
    description: 'DESCRIPTIONTEXT',
    pollName: 'POLLTEXT',
    vCards: ['VCARDTEXT'],
    location: { name: 'PLACENAME' },
    raw: { anyNewKey: 'RAWTEXT' },
    '5215500000000': 'KEYEDTEXT',
    type: 'chat',
    seq: 7,
    fromMe: false,
    hasMedia: false
  }
  const leaks = [
    '5215500000000',
    'PERSONNAME',
    'BODYTEXT',
    'MESSAGEBODYTEXT',
    'CONTENTTEXT',
    'DESCRIPTIONTEXT',
    'POLLTEXT',
    'VCARDTEXT',
    'PLACENAME',
    'RAWTEXT',
    'KEYEDTEXT'
  ]
  const expectNoContent = (lines: Record<string, unknown>[]): void => {
    const output = JSON.stringify(lines)
    for (const leaked of leaks) expect(output).not.toContain(leaked)
  }

  it.each([
    ['as the merge object', (log: Log) => log.info(message, 'got one')],
    ['under a field', (log: Log) => log.info({ message }, 'got one')],
    ['under a listed field', (log: Log) => log.info({ event: message }, 'got one')],
    ['in a list', (log: Log) => log.info({ event: [message] }, 'got one')],
    ['in a map', (log: Log) => log.info({ event: new Map([['body', 'BODYTEXT']]) }, 'got one')],
    ['as a printf argument', (log: Log) => log.info('got %o', message)],
    ['as an error that is not one', (log: Log) => log.error({ err: message }, 'failed')],
    [
      'as a field of an error',
      (log: Log) =>
        log.error({ err: Object.assign(new Error('boom'), { data: message }) }, 'failed')
    ],
    ['as the context of Nest', (log: Log) => log.warn({ context: message }, 'failed')]
  ])('writes no content of it %s', (_name, write) => {
    const { lines, logger } = capture()

    write(logger)

    expect(lines).toHaveLength(1)
    expectNoContent(lines)
  })

  it('keeps the safe fields and counts the ones it left out', () => {
    const { lines, logger } = capture()

    logger.info({ sessionId: 'support', event: message }, 'got one')

    expect(lines[0]).toMatchObject({
      sessionId: 'support',
      event: { type: 'chat', seq: 7, fromMe: false, hasMedia: false, body: REDACTED }
    })
    expect(lines[0]?.['event']).toHaveProperty('omittedFields')
  })

  // A pairing code travels as `{ code }`: `code` is a field of errors only
  it('keeps the code of an error and not the code of an object', () => {
    const { lines, logger } = capture()

    logger.info({ event: { code: 'PAIRING9' } }, 'got one')
    logger.error({ err: Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }) }, 'failed')

    expect(JSON.stringify(lines[0])).not.toContain('PAIRING9')
    expect(lines[1]).toMatchObject({ err: { code: 'ECONNREFUSED', message: 'boom' } })
  })

  it('keeps what an error is when it comes as the context of Nest', () => {
    const { lines, logger } = capture()

    logger.warn({ context: new RangeError('too far') }, 'failed')

    expect(lines[0]).toMatchObject({ context: { type: 'RangeError', message: 'too far' } })
  })

  // `Logger.error(error)` of Nest arrives as `{ err }` with no text, and pino would copy the raw
  // message of the error into `msg` after the redaction
  it('scrubs the text pino takes from an error inside the merge object', () => {
    const { lines, logger } = capture()

    logger.error({ err: new Error('boom token=abc123'), context: 'Filter' })

    expect(JSON.stringify(lines)).not.toContain('abc123')
    expect(lines[0]).toMatchObject({ msg: `boom token=${REDACTED}` })
  })

  // pino's error serializer takes anything with a `message` for an error, and pino copies that
  // message into `msg`
  it.each([
    ['a text', { message: 'BODYTEXT token=abc123', from: '5215500000000@c.us' }],
    ['an object', { message: { body: 'BODYTEXT', other: 'abc123' } }]
  ])('writes no message of something logged as err that is no error: %s', (_name, thrown) => {
    const { lines, logger } = capture()

    logger.error({ err: thrown })
    logger.error({ err: thrown }, 'failed')

    expect(lines).toHaveLength(2)
    const output = JSON.stringify(lines)
    for (const leaked of ['BODYTEXT', 'abc123', '5215500000000']) {
      expect(output).not.toContain(leaked)
    }
  })

  it('hides the name of a sensitive key that reads as data', () => {
    const { lines, logger } = capture()

    logger.info({ 'secret meet me at noon': 1, qr5215500000000: 2, apiKey: 'K' }, 'got one')

    expect(JSON.stringify(lines)).not.toContain('meet me')
    expect(JSON.stringify(lines)).not.toContain('5215500000000')
    expect(lines[0]).toMatchObject({ apiKey: REDACTED, omittedFields: 2 })
  })

  it('does not throw for an error whose name cannot be read', () => {
    const { lines, logger } = capture()
    const error = new Error('boom')
    Object.defineProperty(error, 'cause', {
      get: () => {
        throw new Error('unreadable')
      }
    })

    expect(() => {
      logger.warn({ context: error }, 'failed')
    }).not.toThrow()
    expect(lines).toHaveLength(1)
  })

  // `Logger.error(message, stack)` of Nest reaches pino as a new error named `Error`
  it('never writes the data of a Prisma validation error handed over as its stack', () => {
    const { lines, logger } = capture()
    const error = new Error('Invalid invocation: body: "QUOTEDTEXT"')
    error.stack = 'PrismaClientValidationError: \n  body: "QUOTEDTEXT"\n    at x (a.js:1:1)'

    logger.error({ err: error })

    expect(JSON.stringify(lines)).not.toContain('QUOTEDTEXT')
  })

  it('never writes the data of a Prisma validation error under a long chain of causes', () => {
    const { lines, logger } = capture()
    let error = Object.assign(new Error('body: "QUOTEDTEXT"'), {
      name: 'PrismaClientValidationError'
    })
    for (let depth = 0; depth < 20; depth += 1) error = new Error('wrapped', { cause: error })

    logger.error({ err: error })

    expect(JSON.stringify(lines)).not.toContain('QUOTEDTEXT')
  })

  // Prisma prints the whole data of a query it refuses, the message that was being stored included
  it.each([
    ['as the merge object', (log: Log, error: Error) => log.error({ err: error })],
    ['as the first argument', (log: Log, error: Error) => log.error(error)],
    [
      'as a cause',
      (log: Log, error: Error) => log.error({ err: new Error('could not store', { cause: error }) })
    ],
    ['as the context of Nest', (log: Log, error: Error) => log.warn({ context: error }, 'failed')]
  ])('never writes the data a Prisma validation error quotes %s', (_name, write) => {
    const { lines, logger } = capture()
    class PrismaClientValidationError extends Error {
      override readonly name = 'PrismaClientValidationError'
    }
    const error = new PrismaClientValidationError(
      'Invalid invocation:\n{\n  data: {\n    body: "QUOTEDTEXT"\n  }\n}\nArgument `seq` is missing.'
    )

    write(logger, error)

    const output = JSON.stringify(lines)
    expect(output).not.toContain('QUOTEDTEXT')
    expect(output).toContain('PrismaClientValidationError')
    expect(output).toContain('logger.config.spec')
  })
})

type Log = Pick<ReturnType<typeof pino>, 'info' | 'warn' | 'error'>

function options() {
  return buildPinoHttpOptions({ LOG_LEVEL: 'info', NODE_ENV: 'test' })
}
