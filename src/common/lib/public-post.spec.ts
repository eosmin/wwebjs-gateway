import http, {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { createServer as createRawServer, type AddressInfo } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'

import { ValidationError } from '../errors.js'

import { downloadPublicFile } from './public-download.js'
import { postToPublicUrl, RequestFailedError, type PostOptions } from './public-post.js'

const LOOPBACK = '127.0.0.1'

type Handler = (request: IncomingMessage, response: ServerResponse) => void

// A 101 that nobody asked for: Node hands it to no response callback and reports no error
async function switchingProtocols(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createRawServer(socket => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n')
    })
    socket.on('error', () => undefined)
  })
  await new Promise<void>(resolve => server.listen(0, LOOPBACK, resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  }
}

describe('postToPublicUrl', () => {
  let server: Server
  let port = 0
  let handler: Handler = (_request, response) => response.end()
  const seen: { host: string | undefined; method: string | undefined; body: string }[] = []

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        seen.push({
          host: request.headers.host,
          method: request.method,
          body: Buffer.concat(chunks).toString('utf8')
        })
        handler(request, response)
      })
    })
    await new Promise<void>(resolve => server.listen(0, LOOPBACK, resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  beforeEach(() => {
    seen.length = 0
  })

  const options = (overrides: Partial<PostOptions> = {}): PostOptions => ({
    // The loopback is reachable only because the test allowlists it
    policy: {
      privateHostAllowlist: [LOOPBACK],
      allowPrivate: false,
      resolve: () => Promise.resolve([LOOPBACK])
    },
    headers: { 'content-type': 'application/json' },
    body: '{"a":1}',
    timeoutMs: 2000,
    ...overrides
  })

  it('posts the body byte for byte with the Host of the URL and returns the status', async () => {
    handler = (_request, response) => {
      response.statusCode = 204
      response.end()
    }
    const body = '{"text":"añá 😀"}'

    const result = await postToPublicUrl(`http://bot.test:${port}/in`, options({ body }))

    expect(result.statusCode).toBe(204)
    expect(seen).toEqual([{ host: `bot.test:${port}`, method: 'POST', body }])
  })

  it('reports an error status without throwing', async () => {
    handler = (_request, response) => {
      response.statusCode = 503
      response.end('down')
    }

    await expect(postToPublicUrl(`http://bot.test:${port}/`, options())).resolves.toEqual({
      statusCode: 503
    })
  })

  // The name does not exist in DNS: the connection can only have gone to the address the guard returned
  it('connects to the address the guard returned, not to what the name resolves to', async () => {
    handler = (_request, response) => response.end()

    await postToPublicUrl(`http://does-not-exist.invalid:${port}/`, options())

    expect(seen).toHaveLength(1)
  })

  // DNS rebinding: `localhost` really resolves to the loopback, but the check was told a public
  // address. The socket must go to the public one and never reach the local server.
  it('does not connect to a private address the name resolves to after the check', async () => {
    handler = (_request, response) => response.end()
    const policy = {
      privateHostAllowlist: [],
      allowPrivate: false,
      resolve: () => Promise.resolve(['8.8.8.8'])
    }

    await expect(
      postToPublicUrl(`http://localhost:${port}/`, options({ policy, timeoutMs: 300 }))
    ).rejects.toBeInstanceOf(RequestFailedError)
    expect(seen).toHaveLength(0)
  })

  it('checks the URL again on every call', async () => {
    handler = (_request, response) => response.end()
    const answers = [[LOOPBACK], ['10.0.0.5']]
    const resolve = jest.fn(() => Promise.resolve(answers.shift() ?? []))
    const policy = { privateHostAllowlist: [LOOPBACK], allowPrivate: false, resolve }

    await postToPublicUrl(`http://bot.test:${port}/`, options({ policy }))
    await expect(
      postToPublicUrl(`http://bot.test:${port}/`, options({ policy }))
    ).rejects.toBeInstanceOf(ValidationError)
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(seen).toHaveLength(1)
  })

  // A download reads its answer to the end, which leaves the socket in the pool of the process. The
  // next request to the same name must not ride on it: its own check sent it somewhere else.
  it('does not reuse a pooled socket that leads to another address than the one checked', async () => {
    handler = (_request, response) => response.end('ok')
    const url = `http://pooled.test:${port}/`
    await downloadPublicFile(url, { policy: options().policy, maxBytes: 16, timeoutMs: 2000 })
    // Nothing listens on the IPv6 loopback: a new connection to it fails without leaving the machine
    const moved = {
      privateHostAllowlist: [],
      allowPrivate: true,
      resolve: () => Promise.resolve(['::1'])
    }

    await expect(
      postToPublicUrl(url, options({ policy: moved, timeoutMs: 300 }))
    ).rejects.toBeInstanceOf(RequestFailedError)
    expect(seen).toHaveLength(1)
  })

  // NODE_USE_ENV_PROXY gives the agent of the process a proxy: a request through it would leave from
  // an address the check never saw
  it('goes to the checked address even when the process is configured with a proxy', async () => {
    handler = (_request, response) => response.end()
    const proxied: (string | undefined)[] = []
    const proxy = createServer((request, response) => {
      proxied.push(request.url)
      response.statusCode = 299
      response.end()
    })
    await new Promise<void>(resolve => proxy.listen(0, LOOPBACK, resolve))
    const original = http.globalAgent
    const throughProxy = new http.Agent({
      proxyEnv: { HTTP_PROXY: `http://${LOOPBACK}:${(proxy.address() as AddressInfo).port}` }
    })
    http.globalAgent = throughProxy
    try {
      const result = await postToPublicUrl(`http://bot.test:${port}/`, options())

      expect(result.statusCode).toBe(200)
      expect(proxied).toHaveLength(0)
      expect(seen).toHaveLength(1)
    } finally {
      http.globalAgent = original
      throughProxy.destroy()
      proxy.closeAllConnections()
      await new Promise<void>(resolve => proxy.close(() => resolve()))
    }
  })

  // The socket goes to the pinned address, but TLS still asks for (and verifies) the name of the URL
  it('asks the TLS server for the name of the URL, not for the address it connects to', async () => {
    const names: string[] = []
    const tls = createTlsServer({
      SNICallback: (name, callback) => {
        names.push(name)
        callback(new Error('no certificate for the test'))
      }
    })
    tls.on('tlsClientError', () => undefined)
    await new Promise<void>(resolve => tls.listen(0, LOOPBACK, resolve))
    try {
      await expect(
        postToPublicUrl(`https://secure.test:${(tls.address() as AddressInfo).port}/`, options())
      ).rejects.toBeInstanceOf(RequestFailedError)

      expect(names).toEqual(['secure.test'])
    } finally {
      await new Promise<void>(resolve => tls.close(() => resolve()))
    }
  })

  it('fails, and does not hang, when the receiver switches protocols', async () => {
    const raw = await switchingProtocols()
    try {
      await expect(
        postToPublicUrl(`http://bot.test:${raw.port}/`, options({ timeoutMs: 500 }))
      ).rejects.toMatchObject({ kind: 'connection' })
    } finally {
      await raw.close()
    }
  })

  it('does not follow a redirect and reports its status', async () => {
    handler = (_request, response) => {
      response.statusCode = 302
      response.setHeader('location', 'http://169.254.169.254/latest/meta-data')
      response.end()
    }

    const result = await postToPublicUrl(`http://bot.test:${port}/`, options())

    expect(result.statusCode).toBe(302)
    expect(seen).toHaveLength(1)
  })

  it('fails with a timeout when the receiver does not answer in time', async () => {
    handler = () => undefined

    const failure = await postToPublicUrl(
      `http://bot.test:${port}/`,
      options({ timeoutMs: 150 })
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(RequestFailedError)
    expect(failure).toMatchObject({
      kind: 'timeout',
      message: 'The receiver did not answer in 150 ms'
    })
  })

  it('fails with a connection error, naming the code but not the URL', async () => {
    const closed = createServer()
    await new Promise<void>(resolve => closed.listen(0, LOOPBACK, resolve))
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise<void>(resolve => closed.close(() => resolve()))

    const failure = await postToPublicUrl(
      `http://secret-host.test:${closedPort}/token/abc`,
      options()
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(RequestFailedError)
    expect(failure).toMatchObject({
      kind: 'connection',
      message: 'The connection failed (ECONNREFUSED)'
    })
    expect((failure as Error).message).not.toContain('secret-host')
    expect((failure as Error).message).not.toContain('token')
  })

  it('rejects a URL with credentials or another scheme before connecting', async () => {
    await expect(
      postToPublicUrl(`http://user:pass@bot.test:${port}/`, options())
    ).rejects.toBeInstanceOf(ValidationError)
    await expect(postToPublicUrl('file:///etc/passwd', options())).rejects.toBeInstanceOf(
      ValidationError
    )
    expect(seen).toHaveLength(0)
  })
})
