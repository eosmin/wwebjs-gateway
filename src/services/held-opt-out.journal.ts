import { appendFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { Inject, Injectable, Logger } from '@nestjs/common'

import { KeyedLock } from '../common/lib/keyed-lock.js'
import { LogThrottle } from '../common/lib/log-throttle.js'
import { APP_CONFIG } from '../config/config.module.js'
import type { AppConfig } from '../config/env.schema.js'

import { checkSessionId, type HoldResult } from './send-policy.store.js'

// The folder of the journal inside WWEBJS_DATA_PATH: it survives a restart as the logins do
export const HELD_JOURNAL_DIR = '.held-optouts'
const FAILURE_LOG_MS = 10_000

// Held incoming messages Redis did not take (ADR 0036)
export abstract class HeldOptOutJournal {
  abstract add(sessionId: string, member: string, limit: number): Promise<HoldResult>
  // Throws when what an earlier process wrote cannot be read
  abstract list(sessionId: string): Promise<string[]>
  abstract remove(sessionId: string, members: string[]): Promise<void>
  abstract drop(sessionId: string): Promise<void>
}

// By shape, not by class: an error of another context (Jest) is not an `Error` of this one
const errorCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown'

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

// One file per session, one member per line, readable by the gateway user only. The memory copy is
// what counts while the process lives: a disk that refuses a write loses nothing until it dies.
@Injectable()
export class FileHeldOptOutJournal extends HeldOptOutJournal {
  private readonly logger = new Logger(FileHeldOptOutJournal.name)
  private readonly directory: string
  private readonly lock = new KeyedLock()
  private readonly members = new Map<string, Set<string>>()
  // The sessions whose file has been read into `members`
  private readonly read = new Set<string>()
  // The sessions whose file lacks a member the disk refused
  private readonly behind = new Set<string>()
  private readonly failureLog = new LogThrottle(FAILURE_LOG_MS)

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    super()
    this.directory = resolve(config.WWEBJS_DATA_PATH, HELD_JOURNAL_DIR)
  }

  add(sessionId: string, member: string, limit: number): Promise<HoldResult> {
    return this.lock.run(sessionId, async () => {
      // An unreadable file does not stop the hold: the memory copy still takes it
      await this.load(sessionId).catch(error => this.failed(sessionId, 'read', error))
      const members = this.members.get(sessionId) ?? new Set<string>()
      if (members.has(member)) {
        await this.catchUp(sessionId)
        return 'present'
      }
      if (members.size >= limit) return 'full'
      this.members.set(sessionId, members.add(member))
      try {
        await this.append(sessionId, member)
      } catch (error) {
        this.behind.add(sessionId)
        this.failed(sessionId, 'write', error)
      }
      return 'added'
    })
  }

  list(sessionId: string): Promise<string[]> {
    return this.lock.run(sessionId, async () => {
      await this.load(sessionId)
      await this.catchUp(sessionId)
      return [...(this.members.get(sessionId) ?? [])]
    })
  }

  remove(sessionId: string, members: string[]): Promise<void> {
    return this.lock.run(sessionId, async () => {
      // A file that was not read must not be rewritten: it would lose what it holds
      const whole = await this.load(sessionId).then(
        () => true,
        (error: unknown) => {
          this.failed(sessionId, 'read', error)
          return false
        }
      )
      const held = this.members.get(sessionId)
      if (!held) return
      const before = held.size
      for (const member of members) held.delete(member)
      if (!whole || held.size === before) return
      // A file that keeps a removed member only makes it be compared once more after a restart
      try {
        await this.rewrite(sessionId, held)
      } catch (error) {
        this.failed(sessionId, 'write', error)
      }
    })
  }

  drop(sessionId: string): Promise<void> {
    return this.lock.run(sessionId, async () => {
      this.members.delete(sessionId)
      this.read.delete(sessionId)
      this.behind.delete(sessionId)
      const file = this.file(sessionId)
      // The second is what a crash in the middle of a rewrite leaves
      await Promise.all([rm(file, { force: true }), rm(`${file}.tmp`, { force: true })])
    })
  }

  // Writes what the disk refused before. Only over a file that was read: it is replaced whole
  private async catchUp(sessionId: string): Promise<void> {
    const members = this.members.get(sessionId)
    if (!members || !this.behind.has(sessionId) || !this.read.has(sessionId)) return
    try {
      await this.rewrite(sessionId, members)
      this.behind.delete(sessionId)
    } catch (error) {
      this.failed(sessionId, 'write', error)
    }
  }

  private file(sessionId: string): string {
    return join(this.directory, `${checkSessionId(sessionId)}.log`)
  }

  private async load(sessionId: string): Promise<void> {
    if (this.read.has(sessionId)) return
    let text = ''
    try {
      text = await readFile(this.file(sessionId), 'utf8')
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
    const members = this.members.get(sessionId) ?? new Set<string>()
    for (const line of text.split('\n')) if (line !== '') members.add(line)
    if (members.size > 0) this.members.set(sessionId, members)
    this.read.add(sessionId)
  }

  // The line starts with a break of its own, so one cut short by a crash does not join the next
  private async append(sessionId: string, member: string): Promise<void> {
    const created = await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await appendFile(this.file(sessionId), `\n${member}\n`, { mode: 0o600, flush: true })
    // The name of a new file, and of a new folder, is only safe once its folder is synced
    await syncDirectory(this.directory)
    if (created !== undefined) await syncDirectory(dirname(this.directory))
  }

  private async rewrite(sessionId: string, members: Set<string>): Promise<void> {
    const file = this.file(sessionId)
    if (members.size === 0) {
      this.members.delete(sessionId)
      await rm(file, { force: true })
      return
    }
    const next = `${file}.tmp`
    const handle = await open(next, 'w', 0o600)
    try {
      await handle.writeFile([...members].map(member => `\n${member}\n`).join(''))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(next, file)
    await syncDirectory(this.directory)
  }

  // The session and the error code only: a line holds a chat id
  private failed(sessionId: string, action: 'read' | 'write', error: unknown): void {
    if (!this.failureLog.next()) return
    this.logger.error(
      `[${sessionId}] The held opt-out journal ${action} failed (${errorCode(error)})`
    )
  }
}
