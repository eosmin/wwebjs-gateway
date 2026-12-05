import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { env as processEnv, execPath } from 'node:process'

// The guard of the publish job (scripts/check-package-private.ts) runs for real here, against a fake
// API. It lets the push happen only after it has read that the package is private: a public package
// cannot be made private again.
const TOKEN = 'ghs_not_a_real_token'

interface Answer {
  status: number
  body: string
  headers?: Record<string, string>
}

interface Result {
  code: number
  output: string
}

describe('the check that the image package is private', () => {
  let server: Server
  let api: string
  let answer: Answer
  let requests: { url: string | undefined; authorization: string | undefined }[]

  beforeAll(async () => {
    server = createServer((request, response) => {
      requests.push({ url: request.url, authorization: request.headers.authorization })
      response.writeHead(answer.status, answer.headers)
      response.end(answer.body)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  beforeEach(() => {
    requests = []
    answer = { status: 200, body: JSON.stringify({ visibility: 'private' }) }
  })

  const check = (changed: Record<string, string> = {}): Promise<Result> =>
    new Promise(resolve => {
      const child = execFile(
        execPath,
        [join(process.cwd(), 'scripts/check-package-private.ts')],
        {
          env: {
            PATH: processEnv.PATH,
            GITHUB_API_URL: api,
            GITHUB_TOKEN: TOKEN,
            PACKAGE_OWNER: 'someone',
            PACKAGE_NAME: 'a-package',
            ...changed
          },
          timeout: 20_000
        },
        (_error, stdout, stderr) => {
          resolve({ code: child.exitCode ?? 1, output: `${stdout}${stderr}` })
        }
      )
    })

  it('passes a package it reads as private, asking for that one with the token', async () => {
    const { code, output } = await check()

    expect(code).toBe(0)
    expect(output).toContain('private')
    expect(requests).toEqual([
      { url: '/users/someone/packages/container/a-package', authorization: `Bearer ${TOKEN}` }
    ])
  })

  it.each([
    ['public', { status: 200, body: '{"visibility":"public"}' }],
    ['internal', { status: 200, body: '{"visibility":"internal"}' }],
    ['of a visibility written differently', { status: 200, body: '{"visibility":"Private"}' }],
    ['without a visibility', { status: 200, body: '{"name":"a-package"}' }],
    ['answered with something else than an object', { status: 200, body: '"private"' }],
    ['answered with something that is not JSON', { status: 200, body: '<html>private</html>' }],
    ['answered with nothing', { status: 200, body: 'null' }],
    ['not there', { status: 404, body: '{"visibility":"private"}' }],
    ['not readable by the token', { status: 403, body: '{"visibility":"private"}' }],
    ['asked while the API fails', { status: 500, body: '{"visibility":"private"}' }],
    ['answered with a status that is not 200', { status: 203, body: '{"visibility":"private"}' }]
  ])('refuses a package that is %s', async (_case, given) => {
    answer = given

    const { code, output } = await check()

    expect(code).toBe(1)
    expect(output).toContain('refusing to publish')
    expect(output).not.toContain(TOKEN)
  })

  it('follows no redirect, so the token goes nowhere else', async () => {
    answer = { status: 302, body: '', headers: { location: '/elsewhere' } }

    const { code } = await check()

    expect(code).toBe(1)
    expect(requests).toHaveLength(1)
  })

  it('refuses when the API cannot be reached', async () => {
    const { code, output } = await check({ GITHUB_API_URL: 'http://127.0.0.1:1' })

    expect(code).toBe(1)
    expect(output).toContain('refusing to publish')
    expect(output).not.toContain(TOKEN)
  })

  it.each(['GITHUB_TOKEN', 'PACKAGE_OWNER', 'PACKAGE_NAME'])(
    'refuses, asking nothing, without %s',
    async name => {
      const { code, output } = await check({ [name]: '' })

      expect(code).toBe(1)
      expect(output).toContain(name)
      expect(requests).toEqual([])
    }
  )
})
