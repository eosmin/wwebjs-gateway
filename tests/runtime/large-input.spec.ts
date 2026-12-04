import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

// Past a ceiling of compiled regular expression code, a process that has run long enough gets new
// expressions from V8 without optimizations: a repetition then keeps one backtracking entry for every
// character, and a few MiB of input end in `RangeError: Maximum call stack size exceeded` (a 500).
// `--no-regexp-optimization` starts a process in that state. It has to be a process of its own: an
// expression that already ran in the Jest worker keeps its optimized code
describe('checks of large input when V8 no longer optimizes regular expressions', () => {
  it('answer as they do on small input instead of running out of stack', () => {
    const probe = join(__dirname, 'large-input.probe.ts')

    const output = execFileSync(
      process.execPath,
      ['--no-regexp-optimization', '--import', 'tsx', probe],
      // The timeout of Jest cannot interrupt a call that blocks: a probe that hangs is killed here
      { encoding: 'utf8', cwd: join(__dirname, '../..'), timeout: 50_000 }
    )

    expect(JSON.parse(output)).toEqual({
      unoptimizedRepetition: 'RangeError',
      base64: 'accepted',
      notBase64: 'refused',
      rawBlob: 'omitted',
      rawDataUri: 'omitted',
      mimetype: 'refused',
      startTime: 'refused',
      endTime: 'refused'
    })
  }, 60_000)
})
