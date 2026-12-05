import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PerformanceObserver, performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'

import { jestNodeArgs } from '../../scripts/lib/jest-command.js'

import { releaseAtNextSpecFile, trackSpecLeftovers } from './spec-leftovers.js'

const repository = join(__dirname, '../..')

// How many marks reach an observer that listens for them
function listener(): { count: () => number; observer: PerformanceObserver } {
  let seen = 0
  const observer = new PerformanceObserver(list => {
    seen += list.getEntries().length
  })
  observer.observe({ entryTypes: ['mark'] })
  return { count: () => seen, observer }
}

async function mark(): Promise<void> {
  performance.mark('probe')
  // The entries are delivered on a later turn of the loop
  await sleep(20)
}

describe('trackSpecLeftovers', () => {
  it('disconnects the observers started while it tracks, and no other', async () => {
    const before = listener()
    const release = trackSpecLeftovers()
    const during = listener()

    release()
    await mark()

    expect(during.count()).toBe(0)
    expect(before.count()).toBe(1)
    before.observer.disconnect()
  })

  it('puts `observe` back, so nothing of a spec file stays on the shared class', () => {
    const own = (): unknown => Reflect.get(PerformanceObserver.prototype, 'observe')
    const original = own()

    const release = trackSpecLeftovers()
    expect(own()).not.toBe(original)
    release()

    expect(own()).toBe(original)
  })

  it('clears the unreferenced intervals started while it tracks, and no other', async () => {
    const fired = { before: 0, unreferenced: 0, referenced: 0 }
    const before = setInterval(() => fired.before++, 1).unref()
    const release = trackSpecLeftovers()
    setInterval(() => fired.unreferenced++, 1).unref()
    // Keeps the worker alive: it is a leak, and `scripts/jest-strict.ts` has to go on seeing it
    const referenced = setInterval(() => fired.referenced++, 1)

    release()
    await sleep(20)

    expect(fired.unreferenced).toBe(0)
    expect(fired.referenced).toBeGreaterThan(0)
    expect(fired.before).toBeGreaterThan(0)
    clearInterval(before)
    clearInterval(referenced)
  })

  it('puts `setInterval` back', () => {
    const original = globalThis.setInterval

    const release = trackSpecLeftovers()
    expect(globalThis.setInterval).not.toBe(original)
    release()

    expect(globalThis.setInterval).toBe(original)
  })
})

describe('releaseAtNextSpecFile', () => {
  // The setup file of this very spec file is the first call; each call below stands for the next file
  it('stops what was started since the last call, and never wraps its own wrapper', async () => {
    releaseAtNextSpecFile()
    const own = (): unknown => Reflect.get(PerformanceObserver.prototype, 'observe')
    const during = listener()
    const fired = { count: 0 }
    setInterval(() => fired.count++, 1).unref()
    const wrapper = own()

    releaseAtNextSpecFile()
    await mark()

    expect(during.count()).toBe(0)
    expect(fired.count).toBe(0)
    expect(own()).not.toBe(wrapper)
    const release = trackSpecLeftovers()
    release()
  })
})

// The lists of observers and of timers belong to Node, not to the vm context of a spec file: what is
// never stopped (the Node metrics of `@prometheus-io/client` offer no way to) keeps the whole context
// alive until the worker ends, and a worker too big to be gone in 500 ms fails the run
describe('the vm contexts of finished spec files', () => {
  const SPEC_FILES = 12
  // Reports, after the last spec file, how many vm contexts a full collection leaves
  const reporter = `
    const v8 = require('node:v8')
    const vm = require('node:vm')
    module.exports = class {
      async onRunComplete() {
        v8.setFlagsFromString('--expose-gc')
        const collect = vm.runInNewContext('gc')
        for (let round = 0; round < 5; round++) {
          await new Promise(resolve => setTimeout(resolve, 20))
          collect()
        }
        process.stderr.write('contexts=' + v8.getHeapStatistics().number_of_native_contexts + '\\n')
      }
    }`
  const leftovers = {
    observer: `new (require('node:perf_hooks').PerformanceObserver)(() => undefined)
        .observe({ entryTypes: ['gc'] })`,
    interval: 'setInterval(() => undefined, 60_000).unref()'
  }
  // A file whose tests are all skipped runs no hook, and what its body started is left behind anyway
  const specFile = (leftover: string, skipped: boolean): string => `
    describe${skipped ? '.skip' : ''}('a spec file', () => {
      ${leftover}
      test('leaves something behind', () => undefined)
    })`
  // The hooks of a file run before anything of it is released
  const teardown = `
    let fired = 0
    beforeAll(() => { setInterval(() => fired++, 1).unref() })
    afterAll(async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      if (fired === 0) throw new Error('released before the teardown of the file')
    })
    test('has something to tear down', () => undefined)`

  it('are freed with the setup of the unit suite, whatever the Node metrics leave behind', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'jest-contexts-')))
    try {
      for (let file = 0; file < SPEC_FILES; file++) {
        const leftover = file % 2 === 0 ? leftovers.observer : leftovers.interval
        writeFileSync(join(root, `${file}.test.js`), specFile(leftover, file % 4 < 2))
      }
      writeFileSync(join(root, 'teardown.test.js'), teardown)
      writeFileSync(join(root, 'reporter.js'), reporter)
      const unit = jest.requireActual<{ setupFilesAfterEnv?: string[] }>(
        join(repository, 'jest.config.cts')
      )
      const inRepository = (path: string): string => path.replace('<rootDir>', repository)
      const config = {
        testEnvironment: 'node',
        transform: {
          '^.+\\.ts$': [
            require.resolve('ts-jest'),
            { tsconfig: join(repository, 'tsconfig.spec.json') }
          ]
        },
        moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
        setupFilesAfterEnv: (unit.setupFilesAfterEnv ?? []).map(inRepository),
        reporters: [join(root, 'reporter.js')]
      }

      const run = spawnSync(
        process.execPath,
        jestNodeArgs([
          `--rootDir=${root}`,
          `--config=${JSON.stringify(config)}`,
          '--runInBand',
          '--no-cache'
        ]),
        { cwd: repository, encoding: 'utf8', timeout: 60_000 }
      )

      // With the output of the child, to say why when it fails
      expect({ status: run.status, error: run.error, output: run.stderr }).toMatchObject({
        status: 0
      })
      expect(run.stderr).not.toContain('after the Jest environment')
      const contexts = Number(/contexts=(\d+)/.exec(run.stderr)?.[1])
      // The contexts of Node and Jest themselves, and not one for each spec file
      expect(contexts).toBeLessThan(SPEC_FILES / 2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 70_000)
})
