import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Logger } from '@nestjs/common'

import { TEST_ENV } from '../../tests/helpers/env.js'
import { parseEnv } from '../config/env.schema.js'

import { FileHeldOptOutJournal, HELD_JOURNAL_DIR } from './held-opt-out.journal.js'

describe('FileHeldOptOutJournal', () => {
  let dataPath: string

  beforeEach(() => {
    dataPath = mkdtempSync(join(tmpdir(), 'held-journal-'))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(dataPath, { recursive: true, force: true })
  })

  // A new instance over the same folder is what a restarted process has
  const open = (path = dataPath): FileHeldOptOutJournal =>
    new FileHeldOptOutJournal(parseEnv({ ...TEST_ENV, WWEBJS_DATA_PATH: path }))
  const folder = (): string => join(dataPath, HELD_JOURNAL_DIR)
  const file = (): string => join(folder(), 's1.log')
  const quiet = (): jest.SpyInstance =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

  it('gives a new process what was added', async () => {
    const journal = open()

    expect(await journal.add('s1', 'one', 10)).toBe('added')
    expect(await journal.add('s1', 'one', 10)).toBe('present')

    expect(await open().list('s1')).toEqual(['one'])
    expect(await open().list('s2')).toEqual([])
  })

  it('keeps the files to the user of the gateway', async () => {
    await open().add('s1', 'one', 10)

    expect(statSync(folder()).mode & 0o777).toBe(0o700)
    expect(statSync(file()).mode & 0o777).toBe(0o600)
  })

  it('keeps the mode when it rewrites a file, and removes an empty one', async () => {
    const journal = open()
    await journal.add('s1', 'one', 10)
    await journal.add('s1', 'two', 10)

    await journal.remove('s1', ['one'])
    expect(statSync(file()).mode & 0o777).toBe(0o600)
    expect(await open().list('s1')).toEqual(['two'])

    await journal.remove('s1', ['two'])
    expect(() => statSync(file())).toThrow('ENOENT')
  })

  it('refuses one more than the limit, counting what an earlier process wrote', async () => {
    await open().add('s1', 'one', 1)

    expect(await open().add('s1', 'two', 1)).toBe('full')
    expect(readFileSync(file(), 'utf8')).not.toContain('two')
  })

  it('does not join a line cut short by a crash with the next one', async () => {
    await open().add('s1', 'one', 10)
    writeFileSync(file(), '\ncut sho', { flag: 'a' })

    await open().add('s1', 'two', 10)

    expect(await open().list('s1')).toEqual(['one', 'cut sho', 'two'])
  })

  it('keeps in memory what the disk does not take, and logs no chat', async () => {
    const error = quiet()
    // A file where the folder should be
    writeFileSync(folder(), '')
    const journal = open()

    expect(await journal.add('s1', 'secret@c.us', 10)).toBe('added')

    await expect(journal.list('s1')).rejects.toThrow()
    expect(error).toHaveBeenCalled()
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret')
    rmSync(folder())
    expect(await journal.list('s1')).toEqual(['secret@c.us'])
  })

  it.each([
    [
      'the same entry is added again',
      (journal: FileHeldOptOutJournal) => journal.add('s1', 'one', 10)
    ],
    ['the entries are listed', (journal: FileHeldOptOutJournal) => journal.list('s1')]
  ])('writes what the disk refused once %s', async (_when, again) => {
    quiet()
    mkdirSync(folder())
    writeFileSync(file(), '')
    chmodSync(file(), 0o400)
    const journal = open()
    await journal.add('s1', 'one', 10)
    chmodSync(file(), 0o600)

    await again(journal)

    expect(await open().list('s1')).toEqual(['one'])
  })

  it('refuses to list a file it cannot read', async () => {
    quiet()
    await open().add('s1', 'one', 10)
    chmodSync(file(), 0o000)

    await expect(open().list('s1')).rejects.toThrow('EACCES')
    chmodSync(file(), 0o600)
  })

  it('does not rewrite a file it could not read', async () => {
    quiet()
    await open().add('s1', 'one', 10)
    const journal = open()
    chmodSync(file(), 0o200)
    await journal.add('s1', 'two', 10)

    await journal.remove('s1', ['two'])
    chmodSync(file(), 0o600)

    expect(await open().list('s1')).toContain('one')
  })

  it('leaves nothing of a session behind, a half written file included', async () => {
    await open().add('s1', 'one', 10)
    writeFileSync(`${file()}.tmp`, 'one')

    await open().drop('s1')

    expect(() => statSync(`${file()}.tmp`)).toThrow('ENOENT')
    expect(() => statSync(file())).toThrow('ENOENT')
  })

  it('forgets a session, in memory and on disk', async () => {
    const journal = open()
    await journal.add('s1', 'one', 10)

    await journal.drop('s1')

    expect(await journal.list('s1')).toEqual([])
    expect(() => statSync(file())).toThrow('ENOENT')
  })

  it('writes both of two entries added at the same moment', async () => {
    const journal = open()

    await Promise.all([journal.add('s1', 'one', 10), journal.add('s1', 'two', 10)])

    expect(await open().list('s1')).toEqual(['one', 'two'])
  })

  it('refuses a session id that could leave the folder', async () => {
    await expect(open().drop('../x')).rejects.toThrow('Not a valid session id')
  })
})
