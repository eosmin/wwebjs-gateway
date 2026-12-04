import { execFile } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env as processEnv } from 'node:process'

// scripts/smoke-compose.sh run for real with bash, in a folder of its own and against a fake Docker:
// it removes volumes and writes a file of secrets, so what it must never touch is checked here.
const SECRETS = 'ADMIN_API_KEY=the-operators-own\n'

let dir: string

const at = (...path: string[]): string => join(dir, ...path)

function executable(name: string, body: string): void {
  writeFileSync(at('bin', name), `#!/bin/sh\n${body}\n`)
  chmodSync(at('bin', name), 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smoke-compose-'))
  for (const folder of ['bin', 'scripts', 'deploy']) mkdirSync(at(folder))
  copyFileSync(join(process.cwd(), 'scripts/smoke-compose.sh'), at('scripts', 'smoke-compose.sh'))
  copyFileSync(join(process.cwd(), 'deploy/prod.env.example'), at('deploy', 'prod.env.example'))
  writeFileSync(at('.env.example'), 'METRICS_TOKEN=placeholder\n')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// Every call of docker is written down; `onUp` is what happens while a stack comes up
function fakeDocker(onUp = 'exit 1'): void {
  executable(
    'docker',
    `echo "$@" >> '${at('calls')}'
case "$*" in
  *" up "*) ${onUp} ;;
esac
exit 0`
  )
}

function smoke(variables: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  const environment = { PATH: `${at('bin')}:${processEnv['PATH'] ?? ''}`, ...variables }
  return new Promise(resolve => {
    execFile(
      'bash',
      [at('scripts', 'smoke-compose.sh'), 'image:tag'],
      { env: environment, timeout: 20_000 },
      (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr })
      }
    )
  })
}

const calls = (): string[] =>
  existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8').trim().split('\n') : []

describe('scripts/smoke-compose.sh', () => {
  it('refuses to run beside a file of secrets, and leaves it and Docker alone', async () => {
    writeFileSync(at('.env.production.local'), SECRETS)
    fakeDocker()

    const result = await smoke()

    expect(result.code).toBe(1)
    expect(result.output).toContain('.env.production.local already exists')
    expect(readFileSync(at('.env.production.local'), 'utf8')).toBe(SECRETS)
    expect(calls()).toEqual([])
  })

  // The file is taken before anything slow runs, so nobody can put theirs in its place meanwhile
  it('takes the file of secrets before it starts anything, readable by its owner only', async () => {
    fakeDocker(
      `stat_of='${at('during')}'; ls -l '${at('.env.production.local')}' > "$stat_of"; exit 1`
    )

    await smoke()

    expect(readFileSync(at('during'), 'utf8')).toMatch(/^-rw-------/)
  })

  it('removes the file it wrote, also when a stack does not come up', async () => {
    fakeDocker()

    const result = await smoke()

    expect(result.code).not.toBe(0)
    expect(existsSync(at('.env.production.local'))).toBe(false)
  })

  // The production project is wwebjs-gateway-prod: a prefix must never be able to name it
  it.each(['wwebjs-gateway', 'whatsapp'])(
    'removes volumes of projects of its own only, whatever the prefix (%s)',
    async prefix => {
      fakeDocker()

      await smoke({ COMPOSE_SMOKE_PREFIX: prefix })

      const projects = calls().flatMap(call => /(?:^| )-p (\S+)/.exec(call)?.[1] ?? [])
      expect(projects.length).toBeGreaterThan(0)
      for (const project of projects) {
        expect(project).toMatch(new RegExp(`^${prefix}-smoke-(dev|prod)$`))
      }
      expect(calls().some(call => call.includes('down --volumes'))).toBe(true)
    }
  )

  // Its end removes volumes: a project that is already there is somebody else's, another run included
  it('leaves a project that already has containers alone', async () => {
    fakeDocker()
    executable(
      'docker',
      `echo "$@" >> '${at('calls')}'
case "$*" in
  *" ps --all --quiet") echo 0123456789ab ;;
esac
exit 0`
    )

    const result = await smoke()

    expect(result.code).toBe(1)
    expect(result.output).toContain('already has containers')
    expect(calls().filter(call => / (up|down|stop) /.test(`${call} `))).toEqual([])
    expect(existsSync(at('.env.production.local'))).toBe(false)
  })

  // Compose lets a variable of the shell win over the env file
  it('does not let the settings of the shell reach the stacks', async () => {
    fakeDocker(
      `echo "[$ADMIN_API_KEY][$REDIS_MAXMEMORY][$REDIS_PASSWORD]" > '${at('during')}'; exit 1`
    )

    await smoke({ ADMIN_API_KEY: 'mine', REDIS_MAXMEMORY: '1gb', REDIS_PASSWORD: 'mine' })

    expect(readFileSync(at('during'), 'utf8').trim()).toBe('[][][]')
  })
})
