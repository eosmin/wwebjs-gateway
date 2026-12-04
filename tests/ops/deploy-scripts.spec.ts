import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env as processEnv } from 'node:process'

// The scripts of deploy/ run for real with bash, in a checkout of their own, against fake docker, gpg
// and rsync. They handle the saved logins, which are account credentials, and they remove folders: what
// they refuse and what they leave behind is checked here. The same scripts run against the real stack
// in scripts/smoke-compose.sh.
const SCRIPTS = ['compose.sh', 'backup-sessions.sh', 'restore-sessions.sh']
const RECIPIENT = '0123456789ABCDEF0123456789ABCDEF01234567'
const NO_LOG = '-f deploy/no-container-log.yml'
const GATEWAY_STATE = 'ps --status running --status restarting --status paused --quiet api'

let fakeBin: string
let base: string
let checkout: string
let backups: string

const at = (...path: string[]): string => join(base, ...path)
const flag = (name: string): void => writeFileSync(at(name), '')
const calls = (): string[] =>
  existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8').trim().split('\n') : []
const callIndex = (part: string): number => calls().findIndex(call => call.includes(part))

function executable(name: string, body: string): void {
  writeFileSync(join(fakeBin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(fakeBin, name), 0o755)
}

// `running` is the gateway; a file named after a step makes that step fail. FAKE_BASE is the folder of
// the test that runs
function fakes(): void {
  executable(
    'docker',
    `base="$FAKE_BASE"
echo "$*" >> "$base/calls"
env | grep -E '^(APT_CACHE_BUST|ADMIN_API_KEY|POSTGRES_PASSWORD|API_PORT|DATA_MIN_FREE_MB|COMPOSE_PROJECT_NAME)=' > "$base/environment"
case "$*" in
  *"${GATEWAY_STATE}"*)
    [ -e "$base/ps-fails" ] && exit 1
    [ -e "$base/running" ] && echo 0123456789ab ;;
  *"stop api"*) [ -e "$base/stop-fails" ] && exit 1; rm -f "$base/running" ;;
  *"start api"*) [ -e "$base/start-fails" ] && exit 1; : > "$base/running" ;;
  *pg_dump*) [ -e "$base/dump-fails" ] && exit 1; echo THE-DUMP ;;
  *"--entrypoint tar"*-czf*) [ -e "$base/tar-fails" ] && exit 2; echo THE-LOGINS ;;
  *"--entrypoint tar"*-xzf*) [ -e "$base/extract-fails" ] && exit 2; cat > "$base/extracted" ;;
  *"--entrypoint find"*) [ -e "$base/data-there" ] && echo /data/wwebjs_auth/session-a ;;
  *psql*) if [ -e "$base/tables-there" ]; then echo 12; else echo 0; fi ;;
  *pg_restore*) [ -e "$base/restore-fails" ] && exit 1; cat > "$base/restored" ;;
  *"redis-cli dbsize"*) echo 0 ;;
esac
exit 0`
  )
  executable(
    'gpg',
    `base="$FAKE_BASE"
echo "gpg $*" >> "$base/calls"
for last; do :; done
case "$*" in
  *'--recipient ${RECIPIENT} --encrypt'*) [ -e "$base/key-expired" ] && exit 2; printf 'ENC:'; cat ;;
  *--encrypt*) exit 2 ;;
  *--decrypt*) [ -e "$base/no-private-key" ] && exit 2; sed 's/^ENC://' "$last" ;;
esac`
  )
  executable(
    'rsync',
    `echo "rsync $*" >> "$FAKE_BASE/calls"
[ -e "$FAKE_BASE/rsync-fails" ] && exit 12
exit 0`
  )
}

// macOS checks every new executable the first time it runs, one at a time for the whole machine: with
// fakes and copies of the scripts made again for each test, the spec outlasted the timeout of Jest on a
// loaded laptop. So the fakes are written once, and the scripts of a checkout are links to the real ones
beforeAll(() => {
  fakeBin = mkdtempSync(join(tmpdir(), 'deploy-fakes-'))
  fakes()
})

afterAll(() => {
  rmSync(fakeBin, { recursive: true, force: true })
})

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'deploy-scripts-')))
  checkout = at('checkout')
  backups = at('backups')
  mkdirSync(join(checkout, 'deploy'), { recursive: true })
  // A script finds its checkout from the path it is run by, so a link answers for this one
  for (const script of SCRIPTS) {
    symlinkSync(join(process.cwd(), 'deploy', script), join(checkout, 'deploy', script))
  }
  writeFileSync(join(checkout, '.env.production.local'), 'REDIS_MAXMEMORY=1gb\n')
  flag('running')
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

interface Result {
  code: number
  output: string
}

function run(
  script: string,
  args: string[] = [],
  variables: Record<string, string> = {}
): Promise<Result> {
  const environment = {
    PATH: `${fakeBin}:${processEnv['PATH'] ?? ''}`,
    FAKE_BASE: base,
    BACKUP_DIR: backups,
    BACKUP_GPG_RECIPIENT: RECIPIENT,
    ...variables
  }
  return new Promise(resolve => {
    execFile(
      join(checkout, 'deploy', script),
      args,
      { env: environment, timeout: 20_000 },
      (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : Number(error.code), output: stdout + stderr })
      }
    )
  })
}

const made = (): string[] =>
  existsSync(backups) ? readdirSync(backups).filter(name => !name.startsWith('.')) : []

describe('deploy/compose.sh', () => {
  it('runs the production file with its env file and the week of the build', async () => {
    const result = await run('compose.sh', ['ps'])

    expect(result.code).toBe(0)
    expect(calls()[0]).toBe(
      'compose --env-file .env.production.local -f docker-compose.prod.yml ps'
    )
    expect(readFileSync(at('environment'), 'utf8')).toMatch(/^APT_CACHE_BUST=\d{4}-W\d{2}$/m)
  })

  // Compose lets a variable of the shell win over the env file
  it('does not let a secret of the shell replace the one of the file', async () => {
    await run('compose.sh', ['ps'], { ADMIN_API_KEY: 'stale', POSTGRES_PASSWORD: 'stale' })

    expect(readFileSync(at('environment'), 'utf8')).not.toContain('stale')
  })

  it('does not let the shell move the stack either, and takes a project only by its own name', async () => {
    await run('compose.sh', ['ps'], {
      API_PORT: '9',
      DATA_MIN_FREE_MB: '0',
      COMPOSE_PROJECT_NAME: 'somewhere-else'
    })

    expect(readFileSync(at('environment'), 'utf8')).not.toMatch(/API_PORT|DATA_MIN|COMPOSE_PROJECT/)
    expect(calls()[0]).not.toContain(' -p ')

    await run('compose.sh', ['ps'], { GATEWAY_COMPOSE_PROJECT: 'a-drill' })

    expect(calls()[1]).toContain('compose -p a-drill --env-file')
  })

  it('says what is missing when there is no env file', async () => {
    rmSync(join(checkout, '.env.production.local'))

    const result = await run('compose.sh', ['ps'])

    expect(result.code).toBe(1)
    expect(result.output).toContain('.env.production.local')
    expect(calls()).toEqual([])
  })
})

describe('deploy/backup-sessions.sh', () => {
  it('copies the database and the logins while the gateway is stopped, and starts it again', async () => {
    const result = await run('backup-sessions.sh')

    expect(result.code).toBe(0)
    expect(callIndex('stop api')).toBeLessThan(callIndex('pg_dump'))
    expect(callIndex('stop api')).toBeLessThan(callIndex('-czf'))
    expect(callIndex('start api')).toBeGreaterThan(callIndex('-czf'))
    expect(existsSync(at('running'))).toBe(true)
  })

  it('writes encrypted files only, readable by their owner only', async () => {
    await run('backup-sessions.sh')

    const [folder = ''] = made()
    expect(folder).toMatch(/^gateway-backup-\d{8}T\d{6}Z$/)
    expect(readdirSync(join(backups, folder)).sort()).toEqual([
      'SHA256SUMS',
      'data.tgz.gpg',
      'postgres.dump.gpg'
    ])
    expect(readFileSync(join(backups, folder, 'postgres.dump.gpg'), 'utf8')).toBe('ENC:THE-DUMP\n')
    expect(readFileSync(join(backups, folder, 'data.tgz.gpg'), 'utf8')).toBe('ENC:THE-LOGINS\n')
    expect(statSync(join(backups, folder)).mode & 0o777).toBe(0o700)
    expect(statSync(join(backups, folder, 'data.tgz.gpg')).mode & 0o777).toBe(0o600)
  })

  // The quarantine holds logins that were moved aside on purpose; a probe profile holds nothing
  it('leaves the quarantine and the probe profiles out of the logins', async () => {
    await run('backup-sessions.sh')

    const tar = calls()[callIndex('-czf')] ?? ''
    expect(tar).toContain('--exclude=wwebjs_auth/.quarantine')
    // Only the name the probe gives: a session of the older, unreserved prefix is a real login
    expect(tar).toContain(`--exclude=wwebjs_auth/session-probe-${'[0-9a-f]'.repeat(12)} `)
    expect(tar).toMatch(/ wwebjs_auth wwebjs_cache$/)
  })

  // Docker keeps every line a container writes to its output, also when somebody is attached to it
  it('streams the logins through a container whose output Docker does not keep', async () => {
    await run('backup-sessions.sh')

    expect(calls()[callIndex('-czf')]).toContain(NO_LOG)
  })

  // Cron mails whatever is written: only what needs a person may be
  it('asks Compose to keep quiet', async () => {
    await run('backup-sessions.sh')

    for (const call of calls().filter(call => call.startsWith('compose '))) {
      expect(call).toContain('--progress quiet')
    }
  })

  // A state that cannot be read is not a stopped gateway: the logins would be copied while written
  it('copies nothing when it cannot tell whether the gateway runs', async () => {
    flag('ps-fails')

    const result = await run('backup-sessions.sh')

    expect(result.code).not.toBe(0)
    expect(callIndex('pg_dump')).toBe(-1)
    expect(made()).toEqual([])
  })

  it('still sends the backup off the machine when the gateway does not start again', async () => {
    flag('start-fails')

    const result = await run('backup-sessions.sh', [], { BACKUP_OFFBOX_TARGET: 'host:backups' })

    expect(result.code).not.toBe(0)
    expect(result.output).toContain('DID NOT START')
    expect(callIndex('rsync')).toBeGreaterThan(-1)
  })

  it('finds out that the key cannot encrypt before it stops the gateway', async () => {
    flag('key-expired')

    const result = await run('backup-sessions.sh')

    expect(result.code).not.toBe(0)
    expect(callIndex('stop api')).toBe(-1)
  })

  it('does not start a gateway that was not running', async () => {
    rmSync(at('running'))

    const result = await run('backup-sessions.sh')

    expect(result.code).toBe(0)
    expect(callIndex('start api')).toBe(-1)
  })

  it.each(['dump-fails', 'tar-fails', 'stop-fails'])(
    'keeps no half backup and starts the gateway again when %s',
    async failure => {
      flag(failure)

      const result = await run('backup-sessions.sh')

      expect(result.code).not.toBe(0)
      expect(made()).toEqual([])
      expect(existsSync(at('running'))).toBe(true)
      expect(existsSync(join(checkout, '.deploy.lock'))).toBe(false)
    }
  )

  it.each([
    ['no folder', { BACKUP_DIR: '' }],
    ['a relative folder', { BACKUP_DIR: 'backups' }],
    ['no recipient', { BACKUP_GPG_RECIPIENT: '' }],
    // gpg takes a name or an address too, and picks among the keys that match it
    ['a recipient that is no full fingerprint', { BACKUP_GPG_RECIPIENT: 'someone@example.com' }],
    ['a short key id', { BACKUP_GPG_RECIPIENT: '01234567' }],
    ['a key that is not there', { BACKUP_GPG_RECIPIENT: 'F'.repeat(40) }],
    ['no days to keep', { BACKUP_KEEP_DAYS: '0' }],
    ['days that are no number', { BACKUP_KEEP_DAYS: 'all' }]
  ])('refuses %s before it touches the gateway', async (_case, variables) => {
    const result = await run('backup-sessions.sh', [], variables)

    expect(result.code).not.toBe(0)
    expect(callIndex('stop api')).toBe(-1)
    expect(made()).toEqual([])
  })

  // The repository is public, and the image is built from the checkout
  it('refuses a folder inside the checkout', async () => {
    const result = await run('backup-sessions.sh', [], { BACKUP_DIR: join(checkout, 'backups') })

    expect(result.code).not.toBe(0)
    expect(result.output).toContain('inside the checkout')
    expect(callIndex('stop api')).toBe(-1)
  })

  it('does not run beside another backup or a restore, and leaves their lock', async () => {
    mkdirSync(join(checkout, '.deploy.lock'))

    const result = await run('backup-sessions.sh')

    expect(result.code).not.toBe(0)
    expect(callIndex('stop api')).toBe(-1)
    expect(existsSync(join(checkout, '.deploy.lock'))).toBe(true)
  })

  function old(name: string, days: number): void {
    mkdirSync(join(backups, name), { recursive: true })
    const then = new Date(Date.now() - days * 86_400_000)
    utimesSync(join(backups, name), then, then)
  }

  it('removes its own old backups and nothing else', async () => {
    old('gateway-backup-20200101T000000Z', 40)
    old('gateway-backup-20200102T000000Z', 3)
    old('somebody-elses-folder', 400)
    old('gateway-backup-by-hand', 400)

    const result = await run('backup-sessions.sh', [], { BACKUP_KEEP_DAYS: '14' })

    expect(result.code).toBe(0)
    expect(made()).toHaveLength(4)
    expect(made()).not.toContain('gateway-backup-20200101T000000Z')
  })

  it('sends the new backup off the machine when told where', async () => {
    await run('backup-sessions.sh', [], { BACKUP_OFFBOX_TARGET: 'user@host.example.com:backups' })

    const [folder = ''] = made()
    expect(calls()[callIndex('rsync')]).toBe(
      `rsync -a -- ${join(backups, folder)} user@host.example.com:backups/`
    )
    expect(callIndex('start api')).toBeLessThan(callIndex('rsync'))
  })

  it('fails, and removes nothing old, when the copy off the machine fails', async () => {
    old('gateway-backup-20200101T000000Z', 40)
    flag('rsync-fails')

    const result = await run('backup-sessions.sh', [], { BACKUP_OFFBOX_TARGET: 'host:backups' })

    expect(result.code).not.toBe(0)
    expect(made()).toHaveLength(2)
  })

  it('warns that a backup without a target stays on the machine', async () => {
    const result = await run('backup-sessions.sh')

    expect(result.output).toContain('on this machine only')
  })
})

describe('deploy/restore-sessions.sh', () => {
  async function taken(): Promise<string> {
    await run('backup-sessions.sh')
    rmSync(at('running'))
    rmSync(at('calls'))
    const [folder = ''] = made()
    return join(backups, folder)
  }

  const touched = (): boolean => calls().some(call => /pg_restore|-xzf/.test(call))

  it('restores the database and the logins, and leaves the gateway stopped', async () => {
    const folder = await taken()

    const result = await run('restore-sessions.sh', [folder])

    expect(result.code).toBe(0)
    expect(readFileSync(at('restored'), 'utf8')).toBe('THE-DUMP\n')
    expect(readFileSync(at('extracted'), 'utf8')).toBe('THE-LOGINS\n')
    expect(calls()[callIndex('pg_restore')]).toContain('--single-transaction')
    expect(callIndex('start api')).toBe(-1)
    expect(existsSync(at('running'))).toBe(false)
    expect(calls()[callIndex('-xzf')]).toContain(NO_LOG)
    expect(existsSync(join(checkout, '.deploy.lock'))).toBe(false)
  })

  // An older database forgets what happened since: who asked not to be contacted, above all
  it('says what an older database may have forgotten', async () => {
    const folder = await taken()

    const result = await run('restore-sessions.sh', [folder])

    expect(result.output).toContain('suppression list')
  })

  it('does not run beside a backup', async () => {
    const folder = await taken()
    mkdirSync(join(checkout, '.deploy.lock'))

    const result = await run('restore-sessions.sh', [folder])

    expect(result.code).not.toBe(0)
    expect(touched()).toBe(false)
  })

  it.each([
    ['the gateway runs', 'running', 'is running'],
    ['the state of the gateway cannot be read', 'ps-fails', 'cannot tell'],
    ['the database has tables', 'tables-there', 'not empty'],
    ['the data folder has files', 'data-there', 'not empty'],
    ['the private key is not there', 'no-private-key', 'cannot be decrypted']
  ])('writes nothing when %s', async (_case, state, message) => {
    const folder = await taken()
    flag(state)

    const result = await run('restore-sessions.sh', [folder])

    expect(result.code).not.toBe(0)
    expect(result.output).toContain(message)
    expect(touched()).toBe(false)
  })

  it('writes nothing from a backup that changed since it was taken', async () => {
    const folder = await taken()
    writeFileSync(join(folder, 'data.tgz.gpg'), 'ENC:other\n')

    const result = await run('restore-sessions.sh', [folder])

    expect(result.code).not.toBe(0)
    expect(calls()).toEqual([])
  })

  it.each(['restore-fails', 'extract-fails'])(
    'says not to start the gateway when %s',
    async failure => {
      const folder = await taken()
      flag(failure)

      const result = await run('restore-sessions.sh', [folder])

      expect(result.code).not.toBe(0)
      expect(result.output).toContain('do not start the gateway')
    }
  )

  it('asks for the folder of a backup', async () => {
    const result = await run('restore-sessions.sh')

    expect(result.code).not.toBe(0)
    expect(result.output).toContain('usage')
  })
})
