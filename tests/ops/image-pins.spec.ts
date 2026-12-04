import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse } from 'yaml'

// Every image is pinned by digest, because a tag can be published again with other contents.
// Dependabot reads the Dockerfile and the compose file but not the service containers of a workflow,
// so these tests also fail when the copies of one image drift apart.
interface Services {
  services?: Record<string, { image?: string }>
}
interface Workflow {
  jobs: Record<string, Services>
}

const read = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8')
const PINNED = /^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/

const images = (file: Services): [string, string][] =>
  Object.entries(file.services ?? {}).flatMap(([name, { image }]) =>
    image === undefined ? [] : [[name, image]]
  )

const compose = new Map(images(parse(read('docker-compose.yml')) as Services))
const workflow = parse(read('.github/workflows/ci.yml')) as Workflow
const ciImages = Object.entries(workflow.jobs).flatMap(([job, definition]) =>
  images(definition).map(([service, image]) => ({ job, service, image }))
)
// The images a Dockerfile starts from: every FROM that does not name an earlier stage of the file
function externalBases(dockerfile: string): string[] {
  const stages = new Set<string>()
  const bases: string[] = []
  for (const match of dockerfile.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/gim)) {
    const [, from = '', stage] = match
    if (!stages.has(from)) bases.push(from)
    if (stage !== undefined) stages.add(stage)
  }
  return bases
}

const dockerfileBases = externalBases(read('Dockerfile'))

describe('container images', () => {
  it('pins the base of the Dockerfile by digest', () => {
    expect(dockerfileBases).toHaveLength(1)
    expect(dockerfileBases[0]).toMatch(PINNED)
  })

  it('sees a base without a tag, and one behind a flag', () => {
    const file = 'FROM node:1 AS base\nFROM debian AS tools\nFROM --platform=x alpine\nFROM base\n'

    expect(externalBases(file)).toEqual(['node:1', 'debian', 'alpine'])
  })

  it('builds on the Node of .nvmrc', () => {
    expect(dockerfileBases[0]).toContain(`node:${read('.nvmrc').trim()}-bookworm-slim@`)
  })

  it('pins the images of the compose stack by digest', () => {
    expect([...compose.keys()].sort()).toEqual(['postgres', 'redis'])
    for (const image of compose.values()) expect(image).toMatch(PINNED)
  })

  it('runs CI against exactly the images of the compose stack', () => {
    expect(ciImages.length).toBeGreaterThan(0)
    for (const { job, service, image } of ciImages) {
      expect({ job, service, image }).toEqual({ job, service, image: compose.get(service) })
    }
  })
})
