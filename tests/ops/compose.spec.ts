import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env as processEnv, execPath } from 'node:process'

import { parse } from 'yaml'

import { envSchema } from '../../src/config/env.schema.js'
import { HARD_EXIT_MS } from '../../src/infra/process/hard-exit.js'

// The compose files are read as data: what they promise (the boundary of ADR 0028, the Redis the
// queues need, the production guards of ADR 0007) is checked here, without a Docker daemon.
interface Service {
  image?: string
  build?: { context?: string; args?: Record<string, string> }
  command?: string[]
  env_file?: string
  environment?: Record<string, string>
  ports?: string[]
  volumes?: string[]
  networks?: string[]
  depends_on?: Record<string, { condition?: string }>
  healthcheck?: { test?: string[] }
  restart?: string
  shm_size?: string
  stop_grace_period?: string
  read_only?: boolean
  tmpfs?: string[]
  cap_drop?: string[]
  security_opt?: string[]
  logging?: { driver?: string; options?: Record<string, string> }
}
interface Compose {
  name?: string
  services: Record<string, Service>
  networks?: Record<string, { internal?: boolean } | null>
  volumes?: Record<string, unknown>
}

const read = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8')
const compose = (path: string): Compose => parse(read(path), { merge: true }) as Compose

const DEV = 'docker-compose.yml'
const PROD = 'docker-compose.prod.yml'
const PROD_EXAMPLE = 'deploy/prod.env.example'
const PROD_ENV_FILE = '.env.production.local'

const dev = compose(DEV)
const prod = compose(PROD)

function service(file: Compose, name: string): Service {
  const found = file.services[name]
  if (found === undefined) throw new Error(`there is no service ${name}`)
  return found
}

const seconds = (duration = ''): number => Number(/^(\d+)s$/.exec(duration)?.[1])

// `${NAME}`, `${NAME:-default}` and `${NAME:?message}`, the forms the files use
const VARIABLE = /\$\{(\w+)(?::([-?])([^}]*))?\}/g

function interpolate(value: string, variables: Record<string, string>): string {
  return value.replace(VARIABLE, (_all, name: string, operator?: string, argument?: string) => {
    const set = variables[name] ?? ''
    if (set !== '') return set
    if (operator === '?') throw new Error(`${name} is required`)
    return operator === '-' ? (argument ?? '') : ''
  })
}

function parseEnvFile(text: string): Record<string, string> {
  return Object.fromEntries(
    text.split('\n').flatMap(line => {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
      return match ? [[match[1] ?? '', match[2] ?? '']] : []
    })
  )
}

const required = [...read(PROD).matchAll(VARIABLE)]
  .filter(match => match[2] === '?')
  .map(match => match[1] ?? '')

// The environment the production gateway gets from a filled copy of the example: the env file, with
// what the compose file sets itself on top of it
function productionEnvironment(filled: Record<string, string>): Record<string, string> {
  const variables = { ...parseEnvFile(read(PROD_EXAMPLE)), ...filled }
  const own = Object.entries(service(prod, 'api').environment ?? {}).map(
    ([name, value]) => [name, interpolate(value, variables)] as const
  )
  return { ...variables, ...Object.fromEntries(own) }
}

const FILLED = {
  PUBLIC_BASE_URL: 'https://gateway.example.com',
  ADMIN_API_KEY: 'a'.repeat(48),
  METRICS_TOKEN: 'b'.repeat(48),
  POSTGRES_PASSWORD: 'c'.repeat(48),
  REDIS_PASSWORD: 'd'.repeat(48),
  REDIS_MAXMEMORY: '1gb',
  APT_CACHE_BUST: '2026-W01'
}

describe.each([
  [DEV, dev],
  [PROD, prod]
])('%s', (_file, file) => {
  const api = service(file, 'api')

  it('runs the gateway with the least it needs, as CI runs the image (ADR 0028)', () => {
    expect(api.read_only).toBe(true)
    expect(api.tmpfs).toEqual(['/tmp'])
    expect(api.cap_drop).toEqual(['ALL'])
    expect(api.security_opt).toEqual(['no-new-privileges:true'])
    expect(api.shm_size).toBe('1gb')
  })

  it('gives no service a way out of its container', () => {
    for (const definition of Object.values(file.services)) {
      for (const key of ['privileged', 'cap_add', 'devices', 'pid', 'network_mode', 'init']) {
        expect(definition).not.toHaveProperty(key)
      }
      // Named volumes only: no folder of the host, so no Docker socket either
      for (const volume of definition.volumes ?? []) {
        expect(file.volumes).toHaveProperty(volume.split(':')[0] ?? '')
      }
    }
  })

  it('waits longer for the stop than the hard exit of the gateway', () => {
    expect(seconds(api.stop_grace_period) * 1000).toBeGreaterThanOrEqual(HARD_EXIT_MS + 5000)
  })

  it('keeps the saved logins, the queues and the database in named volumes', () => {
    expect(api.volumes).toEqual(['gateway-data:/data'])
    expect(service(file, 'redis').volumes).toEqual(['redis-data:/data'])
    expect(service(file, 'postgres').volumes).toEqual(['postgres-data:/var/lib/postgresql'])
  })

  it('passes the week to the build, so the browser can receive its fixes', () => {
    expect(api.build?.args).toHaveProperty('APT_CACHE_BUST')
  })

  it('runs a Redis that persists the queues and never evicts them', () => {
    const command = (service(file, 'redis').command ?? []).join(' ')

    expect(command).toContain('--appendonly yes')
    expect(command).toContain('--maxmemory-policy noeviction')
    expect(command).not.toMatch(/allkeys|volatile/)
  })

  it('publishes every port on the loopback only', () => {
    for (const definition of Object.values(file.services)) {
      for (const port of definition.ports ?? []) expect(port).toMatch(/^127\.0\.0\.1:/)
    }
  })

  it('starts the gateway only once its database and Redis are healthy', () => {
    expect(api.depends_on).toEqual({
      postgres: { condition: 'service_healthy' },
      redis: { condition: 'service_healthy' }
    })
    expect(service(file, 'postgres').healthcheck?.test).toBeDefined()
    expect(service(file, 'redis').healthcheck?.test).toBeDefined()
  })

  // The server that initializes an empty database listens on the socket only: a check through it
  // would call the database ready before the gateway can reach it
  it('asks PostgreSQL for its health over TCP', () => {
    expect(service(file, 'postgres').healthcheck?.test).toContain('127.0.0.1')
  })

  // redis-cli exits with 0 when the server answers with an error, such as while it loads its AOF
  it('asks Redis for a PONG, not just for an answer', () => {
    expect(service(file, 'redis').healthcheck?.test?.join(' ')).toContain('grep -q PONG')
  })
})

describe(PROD, () => {
  const api = service(prod, 'api')

  it('is a project of its own, so it never takes over the volumes of the development stack', () => {
    expect(prod.name).toBe('wwebjs-gateway-prod')
  })

  it('runs the images of the development stack', () => {
    for (const name of ['postgres', 'redis']) {
      expect(service(prod, name).image).toBe(service(dev, name).image)
    }
  })

  it('restarts every service and rotates its logs', () => {
    for (const definition of Object.values(prod.services)) {
      expect(definition.restart).toBe('unless-stopped')
      expect(definition.logging?.options).toEqual({ 'max-size': '10m', 'max-file': '5' })
      expect(definition.security_opt).toContain('no-new-privileges:true')
    }
  })

  it('gives PostgreSQL time to stop cleanly', () => {
    expect(seconds(service(prod, 'postgres').stop_grace_period)).toBeGreaterThanOrEqual(60)
  })

  // With TRUST_PROXY_HOPS above 0 a client that reaches the port directly chooses its own address
  it('publishes the gateway only, and only to the host the proxy runs on', () => {
    expect(api.ports).toEqual(['127.0.0.1:${API_PORT:-3000}:3000'])
    expect(service(prod, 'postgres').ports).toBeUndefined()
    expect(service(prod, 'redis').ports).toBeUndefined()
  })

  it('keeps PostgreSQL and Redis on a network with no way out', () => {
    expect(prod.networks?.['backend']?.internal).toBe(true)
    expect(service(prod, 'postgres').networks).toEqual(['backend'])
    expect(service(prod, 'redis').networks).toEqual(['backend'])
    expect(api.networks).toEqual(['backend', 'edge'])
  })

  it('limits the memory of Redis to what the operator chooses', () => {
    expect((service(prod, 'redis').command ?? []).join(' ')).toContain(
      '--maxmemory ${REDIS_MAXMEMORY:?'
    )
  })

  // An internal network does not keep the host out: whoever runs on the server could otherwise read the
  // queued messages and add jobs
  it('asks for a password before Redis answers anything', () => {
    const redis = service(prod, 'redis')

    expect((redis.command ?? []).join(' ')).toContain('--requirepass ${REDIS_PASSWORD:?')
    // redis-cli reads it from here, in the healthcheck and in a shell of the container
    expect(redis.environment?.['REDISCLI_AUTH']).toMatch(/^\$\{REDIS_PASSWORD:\?[^}]*\}$/)
  })

  it('refuses to start without its secrets, and writes none', () => {
    expect(new Set(required)).toEqual(new Set(Object.keys(FILLED)))
    expect(service(prod, 'postgres').environment?.['POSTGRES_PASSWORD']).toMatch(
      /^\$\{POSTGRES_PASSWORD:\?[^}]*\}$/
    )
    expect(read(PROD)).not.toMatch(/gateway:gateway@|replace-this-/)
  })

  it('reads the rest of the settings from a file Git and Docker ignore', () => {
    expect(api.env_file).toBe(PROD_ENV_FILE)
    expect(read('.gitignore').split('\n')).toContain('.env.*.local')
    expect(read('.dockerignore').split('\n')).toContain('**/.env.*')
  })

  it('leaves every required value of the example empty', () => {
    const example = parseEnvFile(read(PROD_EXAMPLE))
    for (const name of required.filter(name => name !== 'APT_CACHE_BUST')) {
      expect({ name, value: example[name] }).toEqual({ name, value: '' })
    }
  })

  it('names only variables the gateway or the compose file reads', () => {
    const known = new Set([
      ...Object.keys(envSchema.shape),
      ...[...read(PROD).matchAll(VARIABLE)].map(match => match[1] ?? '')
    ])
    const named = [...read(PROD_EXAMPLE).matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=/gm)].map(
      match => match[1] ?? ''
    )

    expect(named.filter(name => !known.has(name))).toEqual([])
  })

  it('gives the gateway an environment that passes the production guards', () => {
    const result = envSchema.safeParse(productionEnvironment(FILLED))

    expect(result.error?.issues).toBeUndefined()
    expect(result.data).toMatchObject({
      NODE_ENV: 'production',
      ENABLE_DOCS: false,
      ALLOW_PRIVATE_WEBHOOK_TARGETS: false
    })
  })

  it.each(Object.keys(FILLED).filter(name => name !== 'APT_CACHE_BUST'))(
    'does not resolve without %s',
    name => {
      const run = (): unknown => {
        productionEnvironment({ ...FILLED, [name]: '' })
        return interpolate(JSON.stringify(prod), { ...FILLED, [name]: '' })
      }

      expect(run).toThrow(`${name} is required`)
    }
  )

  // The env file is the operator's: what the boundary and the volume depend on is not left to it
  it('does not let the env file move the logins off the volume or turn a guard off', () => {
    const environment = productionEnvironment({
      ...FILLED,
      NODE_ENV: 'development',
      ENABLE_DOCS: 'true',
      HOST: '127.0.0.1',
      PORT: '8080',
      WWEBJS_DATA_PATH: '/tmp/logins',
      WWEB_CACHE_PATH: '/tmp/cache',
      PUPPETEER_EXECUTABLE_PATH: '',
      DATABASE_URL: 'postgresql://other:other@elsewhere:5432/other',
      REDIS_URL: 'redis://elsewhere:6379'
    })

    expect(environment).toMatchObject({
      NODE_ENV: 'production',
      ENABLE_DOCS: 'false',
      HOST: '0.0.0.0',
      PORT: '3000',
      WWEBJS_DATA_PATH: '/data/wwebjs_auth',
      WWEB_CACHE_PATH: '/data/wwebjs_cache',
      PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium',
      DATABASE_URL: `postgresql://gateway:${FILLED.POSTGRES_PASSWORD}@postgres:5432/gateway`,
      REDIS_URL: `redis://:${FILLED.REDIS_PASSWORD}@redis:6379`
    })
  })
})

// The one-off containers that stream the saved logins through their output
describe('deploy/no-container-log.yml', () => {
  it('keeps Docker from writing that output to its log', () => {
    expect(read('deploy/no-container-log.yml')).toContain('logging: !override')
    // `!override` is a tag of Compose: this parser does not know it, and reads the value under it
    const override = parse(read('deploy/no-container-log.yml'), { logLevel: 'error' }) as Compose
    expect(override.services).toEqual({ api: { logging: { driver: 'none' } } })
  })
})

// Caddy logs a request it could not forward, headers and path included: every backup makes some
describe('deploy/Caddyfile', () => {
  it('leaves the headers and the path out of what Caddy logs', () => {
    const file = read('deploy/Caddyfile')

    expect(file).toMatch(/request>headers delete/)
    expect(file).toMatch(/request>uri delete/)
  })
})

// The healthcheck of production is a script inside the compose file: it is run here for real, against
// a server that answers as /ready does and a folder of this machine
describe('the healthcheck of the production gateway', () => {
  const [kind, binary, flag, script = ''] = service(prod, 'api').healthcheck?.test ?? []
  let server: Server
  let status = 200
  let asked = ''
  let folder: string

  beforeAll(done => {
    folder = mkdtempSync(join(tmpdir(), 'compose-health-'))
    server = createServer((request, response) => {
      asked = request.url ?? ''
      response.writeHead(status).end()
    })
    server.listen(0, '127.0.0.1', done)
  })

  afterAll(done => {
    rmSync(folder, { recursive: true, force: true })
    server.close(done)
  })

  beforeEach(() => {
    status = 200
    asked = ''
  })

  function check(variables: Record<string, string>): Promise<number> {
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const environment = {
      PATH: processEnv['PATH'],
      PORT: String(address.port),
      WWEBJS_DATA_PATH: folder,
      DATA_MIN_FREE_MB: '1',
      ...variables
    }
    return new Promise(resolve => {
      execFile(execPath, ['-e', script], { env: environment, timeout: 10_000 }, error => {
        resolve(error === null ? 0 : Number(error.code))
      })
    })
  }

  it('is a script for the Node of the image', () => {
    expect([kind, binary, flag]).toEqual(['CMD', 'node', '-e'])
    // Compose reads a $ as the start of a variable
    expect(script).not.toContain('$')
  })

  it('is healthy when the gateway is ready and the disk has room', async () => {
    await expect(check({})).resolves.toBe(0)
    expect(asked).toBe('/ready')
  })

  it('is unhealthy while the gateway is not ready', async () => {
    status = 503

    await expect(check({})).resolves.toBe(1)
  })

  it('is unhealthy when the disk of the data folder is short of room', async () => {
    await expect(check({ DATA_MIN_FREE_MB: '1000000000000' })).resolves.toBe(1)
  })

  it.each(['', 'plenty', '-1'])('is unhealthy when the minimum is "%s"', async value => {
    await expect(check({ DATA_MIN_FREE_MB: value })).resolves.toBe(1)
  })

  it('is unhealthy when the data folder is not there', async () => {
    await expect(check({ WWEBJS_DATA_PATH: join(folder, 'gone') })).resolves.toBe(1)
  })

  it('asks for at least 1 GiB unless told otherwise', () => {
    expect(service(prod, 'api').environment?.['DATA_MIN_FREE_MB']).toBe('${DATA_MIN_FREE_MB:-1024}')
  })
})
