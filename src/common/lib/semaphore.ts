// Lets at most `permits` tasks run at once. The others wait their turn: the tasks of one owner keep
// the order they came in, and a freed permit goes to the owner that has waited longest since its last
// turn, so an owner with a long line cannot keep the others out (a task without owner is one owner).
const NO_OWNER = Symbol('no owner')

// The turn did not come within the wait the caller allowed; its task never runs
export class SemaphoreWaitTimeout extends Error {
  constructor(readonly waitedMs: number) {
    super(`No turn came within ${waitedMs} ms`)
    this.name = 'SemaphoreWaitTimeout'
  }
}

export class Semaphore {
  private free: number
  // The owners in the order of their next turn; a Map keeps the order of insertion
  private readonly waiting = new Map<unknown, (() => void)[]>()

  constructor(permits: number) {
    this.free = permits
  }

  async run<T>(task: () => Promise<T>, owner: unknown = NO_OWNER, maxWaitMs?: number): Promise<T> {
    await this.acquire(owner, maxWaitMs)
    try {
      return await task()
    } finally {
      this.release()
    }
  }

  private acquire(owner: unknown, maxWaitMs: number | undefined): Promise<void> {
    if (this.free > 0 && this.waiting.size === 0) {
      this.free -= 1
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const turn = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const line = this.waiting.get(owner)
      if (line) line.push(turn)
      else this.waiting.set(owner, [turn])
      const timer =
        maxWaitMs === undefined
          ? undefined
          : setTimeout(() => {
              this.leave(owner, turn)
              reject(new SemaphoreWaitTimeout(maxWaitMs))
            }, maxWaitMs)
    })
  }

  // A task that gave up leaves its line, so a freed permit never goes to it
  private leave(owner: unknown, turn: () => void): void {
    const line = this.waiting.get(owner)
    if (!line) return
    const index = line.indexOf(turn)
    if (index >= 0) line.splice(index, 1)
    if (line.length === 0) this.waiting.delete(owner)
  }

  private release(): void {
    const first = this.waiting.entries().next()
    if (first.done) {
      this.free += 1
      return
    }
    const [owner, line] = first.value
    const next = line.shift()
    this.waiting.delete(owner)
    // An owner that still waits goes to the back of the rotation
    if (line.length > 0) this.waiting.set(owner, line)
    next?.()
  }
}
