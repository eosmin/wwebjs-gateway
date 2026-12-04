import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env as processEnv } from 'node:process'

import { parse } from 'yaml'

// The weekly scan of main (.github/workflows/image-scan.yml) is the only thing that looks at the image
// when no pull request is open. It has to judge it as the required job of a pull request does, and the
// report it writes runs for real here, with bash, against a fake gh.
interface Step {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
}
interface Job {
  name?: string
  needs?: string
  if?: string
  permissions?: Record<string, string>
  steps: Step[]
}
interface Workflow {
  on: {
    schedule?: { cron: string }[]
    workflow_dispatch?: unknown
    pull_request?: { paths?: string[] }
    push?: unknown
  }
  permissions?: Record<string, string>
  jobs: Record<string, Job>
}

const PATH = '.github/workflows/image-scan.yml'
const load = (path: string): Workflow =>
  parse(readFileSync(join(process.cwd(), path), 'utf8')) as Workflow
const weekly = load(PATH)
const ci = load('.github/workflows/ci.yml')

const stepUsing = (job: Job | undefined, action: string): Step => {
  const found = job?.steps.find(step => step.uses?.startsWith(`${action}@`))
  if (found === undefined) throw new Error(`no step uses ${action}`)
  return found
}

describe('the weekly scan of the image', () => {
  it('runs every week, by hand, and on a pull request that changes it, never on a push', () => {
    const [schedule] = weekly.on.schedule ?? []

    expect(schedule?.cron).toMatch(/^\d{1,2} \d{1,2} \* \* [0-6]$/)
    expect(weekly.on).toHaveProperty('workflow_dispatch')
    expect(weekly.on.pull_request?.paths).toEqual([PATH])
    expect(weekly.on).not.toHaveProperty('push')
  })

  // A second job of the same name would report the same status context as the required one
  it('reuses no name of a job of CI', () => {
    const names = (file: Workflow): string[] =>
      Object.entries(file.jobs).map(([id, job]) => job.name ?? id)

    expect(names(weekly).filter(name => names(ci).includes(name))).toEqual([])
  })

  it('builds the image of the required job from nothing and publishes nothing', () => {
    const build = stepUsing(weekly.jobs['image-scan'], 'docker/build-push-action')
    const required = stepUsing(ci.jobs['security-scan'], 'docker/build-push-action')

    expect(build.uses).toBe(required.uses)
    expect(build.with).toEqual({
      context: required.with?.context,
      file: required.with?.file,
      tags: required.with?.tags,
      load: true,
      push: false,
      pull: true,
      'no-cache': true
    })
  })

  it('judges the image as the required job does', () => {
    const scan = stepUsing(weekly.jobs['image-scan'], 'aquasecurity/trivy-action')
    const required = stepUsing(ci.jobs['security-scan'], 'aquasecurity/trivy-action')

    expect(scan.uses).toBe(required.uses)
    expect(scan.with).toEqual(required.with)
  })

  it('gives each job only what it needs, and runs actions pinned by commit', () => {
    expect(weekly.permissions).toEqual({})
    expect(weekly.jobs['image-scan']?.permissions).toEqual({ contents: 'read' })
    expect(weekly.jobs.report?.permissions).toEqual({ issues: 'write' })
    expect(weekly.jobs.report?.steps.filter(step => step.uses !== undefined)).toEqual([])
    const actions = Object.values(weekly.jobs).flatMap(job =>
      job.steps.flatMap(step => step.uses ?? [])
    )
    expect(actions.filter(action => !/@[0-9a-f]{40}$/.test(action))).toEqual([])
  })

  // `failure()` is false for a job that ran out of time, which GitHub reports as cancelled
  it('reports every run of main that did not pass, and no run of a pull request', () => {
    expect(weekly.jobs.report?.needs).toBe('image-scan')
    expect(weekly.jobs.report?.if).toBe(
      "always() && needs.image-scan.result != 'success' && github.ref == 'refs/heads/main'"
    )
  })
})

describe('the report of a scan that did not pass', () => {
  const RUN_URL = 'https://github.example/o/r/actions/runs/7'
  const script = weekly.jobs.report?.steps[0]?.run ?? ''
  let base: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'image-scan-'))
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  const answer = (name: string, text: string): void => writeFileSync(join(base, name), text)

  // `labels` and `open` are what gh would print; a file named `broken` makes the listing fail
  async function report(): Promise<{ code: number; calls: string }> {
    writeFileSync(
      join(base, 'gh'),
      `#!/bin/sh
echo "$*" >> '${base}/calls'
case "$1 $2" in
  'label list') cat '${base}/labels' 2>/dev/null ;;
  'issue list') [ ! -e '${base}/broken' ] || exit 1; cat '${base}/open' 2>/dev/null ;;
esac
exit 0
`
    )
    chmodSync(join(base, 'gh'), 0o755)
    const code = await new Promise<number>(resolve => {
      const child = execFile(
        'bash',
        ['-e', '-c', script],
        {
          cwd: base,
          env: { PATH: `${base}:${processEnv.PATH ?? ''}`, LABEL: 'image-scan', RUN_URL }
        },
        () => resolve(child.exitCode ?? 1)
      )
    })
    return { code, calls: readFileSync(join(base, 'calls'), 'utf8') }
  }

  it('creates the label and opens an issue that links the run', async () => {
    const { code, calls } = await report()

    expect(code).toBe(0)
    expect(calls).toContain('label create image-scan ')
    expect(calls).toContain('issue create --title Weekly image scan: failed ')
    expect(readFileSync(join(base, 'body.md'), 'utf8')).toContain(RUN_URL)
  })

  it('comments on the issue that is already open instead of opening another', async () => {
    answer('labels', 'bug\nimage-scan\n')
    answer('open', '12\n')

    const { code, calls } = await report()

    expect(code).toBe(0)
    expect(calls).not.toContain('label create')
    expect(calls).not.toContain('issue create')
    expect(calls).toContain('issue comment 12 --body-file body.md')
    expect(readFileSync(join(base, 'body.md'), 'utf8')).toContain(RUN_URL)
  })

  it('fails, and opens nothing, when the open issues cannot be listed', async () => {
    answer('broken', '')

    const { code, calls } = await report()

    expect(code).not.toBe(0)
    expect(calls).not.toContain('issue create')
  })
})
