import type { StoredMessage } from '../database/models.js'

export interface BacklogPage {
  rows: StoredMessage[]
  // The chat holds more unpublished rows than the page
  more: boolean
}

export interface BacklogPorts {
  // The oldest unpublished incoming rows of the chat, up to `limit`
  read(chatId: string, limit: number): Promise<BacklogPage>
  // Hands the rows to the order buffer (or publishes them, without one)
  feed(rows: StoredMessage[]): void
  // Nothing of the chat is left to publish
  emptied(chatId: string): void
  // Resolves once what was fed of these chats went out, or failed
  settle(chatIds: string[]): Promise<void>
  // Marks again what went out and could not be marked; false while that still fails
  confirmMarks(): Promise<boolean>
  // Comes back to the chat later, with the backoff of its failures
  retryLater(chatId: string): void
  failed(error: unknown): void
  stopped(): boolean
  // Runs the task between two events, never in the middle of one
  enqueue(task: () => Promise<void>): void
}

// The unpublished messages of a session, fed back a page at a time (TDD §6.4, crash safety). A long
// outage can leave any number of them, so no more than `pageSize` rows are read and held before they
// went out. While a chat still has rows that were not read, its newer messages must not go out ahead
// of them: `has` tells the pipeline to leave them in the table, where a later page finds them.
export class RecoveryBacklog {
  // The chats to read, in turn
  private readonly queue = new Set<string>()
  // The chats of the backlog that failed and wait for their retry
  private readonly stalled = new Set<string>()
  // What the last page of a chat fed: a row of it that comes back made no progress
  private readonly fed = new Map<string, Set<string>>()
  private settling = false

  constructor(
    private readonly pageSize: number,
    private readonly ports: BacklogPorts
  ) {}

  has(chatId: string): boolean {
    return this.queue.has(chatId) || this.stalled.has(chatId)
  }

  get empty(): boolean {
    return this.queue.size === 0 && this.stalled.size === 0
  }

  // Queues the chats and reads the first page at once, unless a page is on its way out already.
  // It must run between two events.
  async add(chatIds: readonly string[]): Promise<void> {
    for (const chatId of chatIds) {
      this.stalled.delete(chatId)
      this.queue.add(chatId)
    }
    if (!this.settling) await this.step()
  }

  // The chat failed: it stays part of the backlog, but is not read again until it is added back
  stall(chatId: string): void {
    if (!this.queue.delete(chatId)) return
    this.stalled.add(chatId)
    this.fed.delete(chatId)
  }

  clear(): void {
    this.queue.clear()
    this.stalled.clear()
    this.fed.clear()
  }

  // One page, shared by as many chats as fit in it. A chat with more than fits goes to the back of
  // the queue, so a long one does not keep the others waiting.
  private async step(): Promise<void> {
    const [first] = this.queue
    if (first === undefined || this.ports.stopped()) return
    // The database does not take writes: publishing more would only be repeated later
    if (!(await this.ports.confirmMarks())) {
      this.ports.retryLater(first)
      return
    }
    let room = this.pageSize
    const touched: string[] = []
    for (const chatId of [...this.queue]) {
      if (room <= 0 || this.ports.stopped()) break
      // A chat can fail while the step reads the ones before it: it waits for its retry
      if (!this.queue.has(chatId)) continue
      let page: BacklogPage
      try {
        page = await this.ports.read(chatId, room)
      } catch (error) {
        this.ports.failed(error)
        // The others wait for this retry too: they read the same table
        this.ports.retryLater(chatId)
        return
      }
      if (!this.queue.has(chatId)) continue
      // Its burst is not cut to fill what others left of the page: it opens the next one
      if (page.more && room < this.pageSize) break
      const previous = this.fed.get(chatId)
      if (previous && page.rows.some(row => previous.has(row.id))) {
        this.ports.retryLater(chatId)
        continue
      }
      this.queue.delete(chatId)
      if (page.more) {
        this.queue.add(chatId)
        this.fed.set(chatId, new Set(page.rows.map(row => row.id)))
        touched.push(chatId)
      } else {
        this.fed.delete(chatId)
        if (page.rows.length === 0) this.ports.emptied(chatId)
        else touched.push(chatId)
      }
      room -= page.rows.length
      // Same turn as leaving the queue: a message of the chat that comes next queues behind these
      this.ports.feed(page.rows)
    }
    if (this.queue.size === 0) return
    this.settling = true
    void this.ports.settle(touched).then(() => {
      this.ports.enqueue(async () => {
        this.settling = false
        await this.step()
      })
    })
  }
}
