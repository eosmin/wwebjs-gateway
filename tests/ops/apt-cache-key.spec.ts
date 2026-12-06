import { execFile } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env as processEnv } from 'node:process'

import { parse } from 'yaml'

// CI caches the layers of the image (type=gha), and the text of the RUN that installs the Debian
// packages never changes, so the key it is built with is what lets a fix of Debian reach the image.
// scripts/apt-cache-key.sh makes that key from what the archive serves; it runs here, with bash,
// against a server that plays the archive.
const SCRIPT = join(process.cwd(), 'scripts/apt-cache-key.sh')
const DOCKERFILE = join(process.cwd(), 'Dockerfile')
const KEY = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/

interface Archive {
  server: Server
  url: string
  files: Map<string, string>
  requested: string[]
}

async function startArchive(): Promise<Archive> {
  const files = new Map<string, string>()
  const requested: string[] = []
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    requested.push(path)
    const body = files.get(path)
    if (body === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain' }).end(body)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the archive has no port')
  return { server, url: `http://127.0.0.1:${address.port}`, files, requested }
}

const publish = (archive: Archive, codename = 'bookworm'): void => {
  archive.files.set(`/debian/dists/${codename}/InRelease`, 'Suite: stable\nmain 1')
  archive.files.set(
    `/debian/dists/${codename}-updates/InRelease`,
    'Suite: stable-updates\nupdates 1'
  )
  archive.files.set(
    `/debian-security/dists/${codename}-security/InRelease`,
    'Suite: stable-security\nsecurity 1'
  )
}

interface Run {
  code: number
  stdout: string
  stderr: string
}
const run = (archive: Archive, dockerfile = DOCKERFILE): Promise<Run> =>
  new Promise(resolve => {
    execFile(
      'bash',
      [SCRIPT, dockerfile],
      { env: { ...processEnv, APT_MIRROR: archive.url }, timeout: 60_000 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
        resolve({ code, stdout: stdout.trim(), stderr })
      }
    )
  })

describe('the key of the apt layer of the image', () => {
  let archive: Archive
  beforeEach(async () => {
    archive = await startArchive()
    publish(archive)
  })
  afterEach(async () => {
    await new Promise<void>(resolve => archive.server.close(() => resolve()))
  })

  it('is the day and a digest of the archive', async () => {
    const { code, stdout } = await run(archive)

    expect(code).toBe(0)
    expect(stdout).toMatch(KEY)
    expect(stdout.slice(0, 10)).toBe(new Date().toISOString().slice(0, 10))
  })

  it('stays the same while the archive does not change, so the layer is reused', async () => {
    const first = await run(archive)
    const second = await run(archive)

    expect(second.stdout).toBe(first.stdout)
  })

  // The three places a package of the image can come from: the release, its updates and the security
  // archive, where Chromium is fixed. A fix published in any of them has to change the key.
  it.each([
    ['the release', '/debian/dists/bookworm/InRelease'],
    ['the updates', '/debian/dists/bookworm-updates/InRelease'],
    ['the security archive', '/debian-security/dists/bookworm-security/InRelease']
  ])('changes when %s publishes something', async (_name, path) => {
    const before = await run(archive)
    archive.files.set(path, 'Suite: stable\npublished after the last build')
    const after = await run(archive)

    expect(before.stdout).toMatch(KEY)
    expect(after.stdout).toMatch(KEY)
    expect(after.stdout).not.toBe(before.stdout)
  })

  it('asks for the archive of the Debian the base image is, and for nothing else', async () => {
    await run(archive)

    expect(archive.requested.sort()).toEqual([
      '/debian-security/dists/bookworm-security/InRelease',
      '/debian/dists/bookworm-updates/InRelease',
      '/debian/dists/bookworm/InRelease'
    ])
  })

  it('follows the Debian of the base image when the Dockerfile moves to another', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apt-key-'))
    try {
      const moved = join(dir, 'Dockerfile')
      writeFileSync(
        moved,
        readFileSync(DOCKERFILE, 'utf8').replace(/-bookworm-slim@/u, '-trixie-slim@')
      )
      publish(archive, 'trixie')
      archive.files.delete('/debian/dists/bookworm/InRelease')

      const { code, stdout } = await run(archive, moved)

      expect(code).toBe(0)
      expect(stdout).toMatch(KEY)
      expect(archive.requested).toContain('/debian-security/dists/trixie-security/InRelease')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // An archive that does not answer must not leave the old layer in place: a key that cannot be
  // computed is one nobody built with before, so the layer is rebuilt, and the log says why
  it('is a key nobody used when the archive does not answer, and says so', async () => {
    archive.files.delete('/debian-security/dists/bookworm-security/InRelease')

    const first = await run(archive)
    const second = await run(archive)

    expect(first.code).toBe(0)
    expect(first.stdout).toMatch(/^\d{4}-\d{2}-\d{2}-unknown-\d+-\d+$/)
    expect(second.stdout).not.toBe(first.stdout)
    expect(first.stderr).toContain('::warning::')
  })

  it.each([
    ['an empty body', ''],
    ['an error page', '<html>503</html>']
  ])('does not take %s for a release file', async (_name, body) => {
    archive.files.set('/debian-security/dists/bookworm-security/InRelease', body)

    const { code, stdout } = await run(archive)

    expect(code).toBe(0)
    expect(stdout).toMatch(/-unknown-/u)
  })

  it('fails when the Dockerfile names no Debian, instead of watching the wrong archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apt-key-'))
    try {
      const odd = join(dir, 'Dockerfile')
      writeFileSync(odd, 'FROM node:24.20.0-alpine@sha256:' + 'a'.repeat(64) + ' AS base\n')

      const { code, stderr } = await run(archive, odd)

      expect(code).not.toBe(0)
      expect(stderr).toContain('Debian')
      expect(archive.requested).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the CI job that builds the image', () => {
  interface Step {
    id?: string
    run?: string
    with?: Record<string, unknown>
  }
  interface Workflow {
    jobs: Record<string, { steps: Step[] }>
  }
  const ci = parse(
    readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')
  ) as Workflow
  const steps = ci.jobs['security-scan']?.steps ?? []

  // The step of the workflow, run as GitHub runs it (bash -e -o pipefail), with a Dockerfile the script
  // refuses: the step has to fail, not hand an empty key to the build
  it('stops when the script refuses, instead of building with an empty key', async () => {
    const keyStep = steps.find(step => step.run?.includes('scripts/apt-cache-key.sh'))
    const dir = mkdtempSync(join(tmpdir(), 'apt-step-'))
    try {
      mkdirSync(join(dir, 'scripts'))
      copyFileSync(SCRIPT, join(dir, 'scripts/apt-cache-key.sh'))
      writeFileSync(
        join(dir, 'Dockerfile'),
        'FROM node:24.20.0-alpine@sha256:' + 'a'.repeat(64) + '\n'
      )
      writeFileSync(join(dir, 'output'), '')

      const code = await new Promise<number>(resolve => {
        execFile(
          'bash',
          ['-e', '-o', 'pipefail', '-c', keyStep?.run ?? 'exit 99'],
          { cwd: dir, env: { ...processEnv, GITHUB_OUTPUT: join(dir, 'output') } },
          error => resolve(error === null ? 0 : typeof error.code === 'number' ? error.code : 1)
        )
      })

      expect(code).not.toBe(0)
      expect(readFileSync(join(dir, 'output'), 'utf8')).not.toContain('key=')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('builds with the key of the script, not with the week', () => {
    const keyStep = steps.find(step => step.run?.includes('scripts/apt-cache-key.sh'))
    const build = steps.find(step => step.with?.['file'] === 'Dockerfile')

    expect(keyStep?.id).toBeDefined()
    expect(build?.with?.['build-args']).toBe(
      `APT_CACHE_BUST=\${{ steps.${keyStep?.id}.outputs.key }}`
    )
    expect(JSON.stringify(steps)).not.toContain('%V')
  })
})
