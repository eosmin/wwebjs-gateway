import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { STOP_SIGNALS } from '../../src/infra/process/hard-exit.js'

// docker-entrypoint.sh run for real with sh, against a fake Prisma CLI and a fake node. The steps are
// ordered through marker files, never through timing.
const ENTRYPOINT = join(process.cwd(), 'docker-entrypoint.sh')
const POLL_MS = 20

let dir: string
let running: Promise<unknown> = Promise.resolve()
let over = false

const marker = (name: string): string => join(dir, name)

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

async function appears(name: string): Promise<void> {
  while (!existsSync(marker(name))) {
    if (over) throw new Error(`the entrypoint ended without the marker ${name}`)
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}

function start(env: Record<string, string> = { DATABASE_URL: 'postgresql://fake' }) {
  const child = spawn('sh', [ENTRYPOINT], {
    cwd: dir,
    env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, MARKERS: dir, ...env },
    stdio: 'ignore'
  })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => {
      over = true
      resolve({ code, signal })
    })
  })
  over = false
  running = exit
  return { child, exit }
}

// The migration says it started, then waits to be told to end, with the status it is told
function slowPrisma(): void {
  executable(
    join(dir, 'node_modules/.bin/prisma'),
    [
      'echo "$@" > "$MARKERS/started"',
      // The folder goes away with the test: a migration left behind must not wait for ever
      'while [ ! -f "$MARKERS/release" ]; do [ -d "$MARKERS" ] || exit 1; sleep 0.02; done',
      'touch "$MARKERS/migrated"',
      'exit "$(cat "$MARKERS/release")"'
    ].join('\n')
  )
}

const release = (status = 0): void => writeFileSync(marker('release'), String(status))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'entrypoint-'))
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
  slowPrisma()
  executable(join(dir, 'bin/node'), 'echo "$$ $*" > "$MARKERS/node"')
})

afterEach(async () => {
  // A migration left waiting by a failed test must not outlive it
  release()
  await running
  rmSync(dir, { recursive: true, force: true })
})

describe('docker-entrypoint.sh', () => {
  it('migrates and then becomes the gateway, in the same process', async () => {
    const { child, exit } = start()
    await appears('started')
    expect(existsSync(marker('node'))).toBe(false)
    release()

    expect(await exit).toEqual({ code: 0, signal: null })
    expect(readFileSync(marker('started'), 'utf8').trim()).toBe('migrate deploy')
    expect(readFileSync(marker('node'), 'utf8').trim()).toBe(`${child.pid} dist/main.js`)
  })

  it('does not start the gateway when the migration fails', async () => {
    const { exit } = start()
    await appears('started')
    release(1)

    expect(await exit).toEqual({ code: 1, signal: null })
    expect(existsSync(marker('node'))).toBe(false)
  })

  it('does nothing without DATABASE_URL', async () => {
    const { exit } = start({})

    expect((await exit).code).not.toBe(0)
    expect(existsSync(marker('started'))).toBe(false)
    expect(existsSync(marker('node'))).toBe(false)
  })

  // A migration that is cut short stays recorded as failed and blocks every later start, so a stop
  // waits for it and then starts nothing
  it.each(STOP_SIGNALS)(
    'lets a running migration end on %s and does not start the gateway',
    async signal => {
      const { child, exit } = start()
      await appears('started')
      child.kill(signal)
      release()

      expect(await exit).toEqual({ code: 143, signal: null })
      expect(existsSync(marker('migrated'))).toBe(true)
      expect(existsSync(marker('node'))).toBe(false)
    }
  )
})
