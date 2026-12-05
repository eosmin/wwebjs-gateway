import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse } from 'yaml'

// The publish job of .github/workflows/ci.yml (step 11.6) is the only thing that sends the image
// anywhere. The image has to stay private, so what may start it, what it may do and what it does
// before the push are held here.
interface Step {
  name?: string
  id?: string
  if?: string
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
  'continue-on-error'?: boolean
}
interface Job {
  needs?: string | string[]
  if?: string
  permissions?: Record<string, string>
  outputs?: Record<string, string>
  steps: Step[]
}
interface Workflow {
  permissions?: Record<string, string>
  jobs: Record<string, Job>
}

const ci = parse(readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')) as Workflow
const required = ['lint-and-types', 'unit-tests', 'integration-tests', 'security-scan']
const publish = ci.jobs.publish
const steps = publish?.steps ?? []
const scanned = ci.jobs['security-scan']

const indexOf = (what: string, test: (step: Step) => boolean): number => {
  const found = steps.findIndex(test)
  if (found < 0) throw new Error(`no step ${what}`)
  return found
}
const using = (job: Job | undefined, action: string): Step => {
  const found = job?.steps.find(step => step.uses?.startsWith(`${action}@`))
  if (found === undefined) throw new Error(`no step uses ${action}`)
  return found
}
const guard = (): number =>
  indexOf('checks the visibility', step => step.run?.includes('check-package-private') === true)
const push = (): number => indexOf('pushes', step => step.run?.includes('docker push') === true)

describe('the publish job', () => {
  it('runs only for a push to main, after the four required checks passed', () => {
    expect(publish?.needs).toEqual(required)
    // No `always()` and no other status function: a check that did not pass skips the job
    expect(publish?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'")
  })

  it('is the only job that can write packages', () => {
    expect(ci.permissions).toEqual({ contents: 'read' })
    expect(publish?.permissions).toEqual({ contents: 'read', packages: 'write' })
    for (const [name, job] of Object.entries(ci.jobs)) {
      if (name !== 'publish') expect(job.permissions?.packages).toBeUndefined()
    }
  })

  it('runs actions pinned by commit and holds no secret but the token of the run', () => {
    const actions = steps.flatMap(step => step.uses ?? [])
    expect(actions.filter(action => !/@[0-9a-f]{40}$/.test(action))).toEqual([])
    expect(JSON.stringify(publish)).not.toContain('secrets.')
  })

  it('builds what the required job built, from its cache, and pushes nothing while building', () => {
    const build = using(publish, 'docker/build-push-action')
    const original = using(scanned, 'docker/build-push-action')

    expect(build.uses).toBe(original.uses)
    expect(build.with).toEqual({
      context: original.with?.context,
      file: original.with?.file,
      tags: original.with?.tags,
      load: true,
      push: false,
      'build-args': 'APT_CACHE_BUST=${{ needs.security-scan.outputs.apt-week }}',
      'cache-from': original.with?.['cache-from']
    })
    expect(scanned?.outputs?.['apt-week']).toBe('${{ steps.apt-week.outputs.week }}')
  })

  it('refuses an image whose layers are not those the required job tried', () => {
    expect(scanned?.outputs?.layers).toBe('${{ steps.layers.outputs.layers }}')
    const record = scanned?.steps.find(step => step.id === 'layers')
    const compare = steps[indexOf('compares the layers', step => step.env?.TRIED !== undefined)]

    expect(record?.run).toContain("--format '{{json .RootFS.Layers}}' wwebjs-gateway:ci")
    expect(compare?.env?.TRIED).toBe('${{ needs.security-scan.outputs.layers }}')
    expect(compare?.run).toContain("--format '{{json .RootFS.Layers}}' wwebjs-gateway:ci")
    expect(steps.indexOf(compare as Step)).toBeLessThan(push())
  })

  it('scans the image it pushes, as the required job does', () => {
    const scan = using(publish, 'aquasecurity/trivy-action')
    const original = using(scanned, 'aquasecurity/trivy-action')

    expect(scan.uses).toBe(original.uses)
    expect(scan.with).toEqual(original.with)
    expect(steps.indexOf(scan)).toBeLessThan(push())
  })

  it('reads that the package is private right before the push, and nothing can skip that', () => {
    expect(guard()).toBe(push() - 1)
    expect(steps[guard()]?.env).toEqual({
      GITHUB_TOKEN: '${{ github.token }}',
      PACKAGE_OWNER: '${{ github.repository_owner }}',
      PACKAGE_NAME: 'wwebjs-gateway'
    })
    for (const step of steps) {
      expect(step.if).toBeUndefined()
      expect(step['continue-on-error']).toBeUndefined()
    }
  })

  it('pushes to that package alone, under the commit it was built from', () => {
    const step = steps[push()]
    const pushes = step?.run?.split('\n').filter(line => line.includes('docker push'))

    expect(step?.env?.IMAGE).toBe('ghcr.io/${{ github.repository_owner }}/wwebjs-gateway')
    expect(pushes).toEqual(['docker push "$IMAGE:sha-$GITHUB_SHA"'])
    // The token reaches docker on its input, never on a command line
    expect(step?.run).toContain('--password-stdin')
    const others = steps.filter(other => other !== step).map(other => other.run ?? '')
    expect(others.join('\n')).not.toContain('docker login')
  })

  it('is the only place of any workflow job that logs in to a registry or pushes', () => {
    for (const [name, job] of Object.entries(ci.jobs)) {
      if (name === 'publish') continue
      expect(job.steps.map(step => step.run ?? '').join('\n')).not.toMatch(/docker (login|push)/)
      expect(job.steps.filter(step => step.with?.push === true)).toEqual([])
    }
  })
})
