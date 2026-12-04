import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

// All the workers die at the same moment when the run ends, and Jest gives each one 500 ms: with a
// worker per core (11 on a 12-core laptop) healthy workers needed 150 to 450 ms and runs failed on the
// slow ones. What each one holds when it dies is the business of `scripts/lib/jest-command.ts`.
describe('the number of Jest workers', () => {
  const config = join(__dirname, '../../jest.config.cts')
  // Read in a Node of its own, which can claim any number of cores before it loads the configuration
  const workersWith = (cores: number): number =>
    Number(
      execFileSync(
        process.execPath,
        [
          '-e',
          `require('node:os').availableParallelism = () => ${cores}
          process.stdout.write(String(require(process.argv[1]).maxWorkers))`,
          config
        ],
        { encoding: 'utf8' }
      )
    )

  it.each([
    [1, 1],
    [4, 3],
    [7, 6],
    [12, 6],
    [64, 6]
  ])('with %i cores runs %i: the default of Jest up to six', (cores, workers) => {
    expect(workersWith(cores)).toBe(workers)
  })
})
