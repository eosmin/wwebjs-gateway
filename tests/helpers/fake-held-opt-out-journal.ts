import { HeldOptOutJournal } from '../../src/services/held-opt-out.journal.js'
import type { HoldResult } from '../../src/services/send-policy.store.js'

// An in-memory journal for the unit tests of the policy, which run on fake timers and so cannot
// wait for the disk. It outlives a service, as the files outlive a process.
export class FakeHeldOptOutJournal extends HeldOptOutJournal {
  private readonly members = new Map<string, Set<string>>()

  private readonly heldRemoves: Promise<void>[] = []

  // The next `remove` acts only when the returned function is called: a slow disk
  releaseNextRemove(): () => void {
    let release!: () => void
    this.heldRemoves.push(
      new Promise<void>(done => {
        release = done
      })
    )
    return release
  }

  add(sessionId: string, member: string, limit: number): Promise<HoldResult> {
    const held = this.members.get(sessionId) ?? new Set<string>()
    if (held.has(member)) return Promise.resolve('present')
    if (held.size >= limit) return Promise.resolve('full')
    this.members.set(sessionId, held.add(member))
    return Promise.resolve('added')
  }

  list(sessionId: string): Promise<string[]> {
    return Promise.resolve([...(this.members.get(sessionId) ?? [])])
  }

  async remove(sessionId: string, members: string[]): Promise<void> {
    await this.heldRemoves.shift()
    for (const member of members) this.members.get(sessionId)?.delete(member)
  }

  drop(sessionId: string): Promise<void> {
    this.members.delete(sessionId)
    return Promise.resolve()
  }
}
