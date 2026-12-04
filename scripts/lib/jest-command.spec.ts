import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { JEST_NODE_FLAGS, jestNodeArgs } from './jest-command.js'

describe('jestNodeArgs', () => {
  it('puts the Node flags before the Jest binary and the arguments after it', () => {
    expect(jestNodeArgs(['--coverage', 'src/a.spec.ts'])).toEqual([
      '--no-compilation-cache',
      '--heap-growing-percent=20',
      'node_modules/jest/bin/jest.js',
      '--coverage',
      'src/a.spec.ts'
    ])
  })

  // The flags only help if the processes that die at the end of a run have them. This runs the wrapper
  // of `pnpm test` itself: it must pass them on, and Jest must copy them to its workers
  it('reaches the worker processes of Jest through `scripts/jest-strict.ts`', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'jest-flags-')))
    const probe = `test('flags', () => {
      expect(typeof process.send).toBe('function')
      expect(process.execArgv).toEqual(expect.arrayContaining(${JSON.stringify(JEST_NODE_FLAGS)}))
    })`
    try {
      writeFileSync(join(root, 'a.test.js'), probe)
      writeFileSync(join(root, 'b.test.js'), probe)
      const run = spawnSync(
        process.execPath,
        [
          '--import=tsx',
          'scripts/jest-strict.ts',
          `--rootDir=${root}`,
          '--config={"testEnvironment":"node"}',
          '--maxWorkers=2',
          '--no-cache'
        ],
        { encoding: 'utf8', timeout: 60_000 }
      )

      expect(run.stderr).toContain('2 passed')
      expect(run.status).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 70_000)
})
