import { execFileSync } from 'node:child_process'
import { availableParallelism } from 'node:os'

// Every worker holds about 500 MB when the run ends, and all of them die at the same moment. Jest gives
// each one 500 ms, most of which the system spends taking that memory back: with a worker per core
// (11 on a 12-core laptop) healthy workers needed 150 to 450 ms and runs failed on the slow ones.
describe('the number of Jest workers', () => {
  // Read in a Node of its own: Jest itself cannot load its configuration from inside a test
  const configured = (): number =>
    Number(
      execFileSync(
        process.execPath,
        ['-e', "process.stdout.write(String(require('./jest.config.cts').maxWorkers))"],
        { encoding: 'utf8' }
      )
    )

  it('is the default of Jest, one less than the cores, up to six', () => {
    expect(configured()).toBe(Math.min(6, Math.max(1, availableParallelism() - 1)))
  })
})
