import { Logger } from '@nestjs/common'

import { withTimeout } from '../../common/lib/timeout.js'

// What the graceful shutdown gives each of its phases. Together they stay under HARD_EXIT_MS: the
// bounds of what runs inside a phase add up to more when everything is stuck, and the phase cap is
// what keeps the later phases (sessions down, `seq` saved, connections closed) from never starting.
export const SHUTDOWN_PHASE_MS = {
  // The order buffers flush while the sends in flight end (a send worker gets 15 s, then is forced)
  work: 17_000,
  // What carries the events of that work: webhook dispatch and the workers behind the queues
  consumers: 5000,
  // The Nest hooks: sessions destroyed, pipelines closed, Postgres and Redis disconnected
  close: 7000
} as const

export interface ShutdownPhase {
  name: string
  budgetMs: number
  run: () => Promise<unknown>
}

// Runs the phases in order. One that fails or does not end in time is logged (name and error class
// only) and left behind. Resolves true when every phase ended well.
export async function runPhases(phases: readonly ShutdownPhase[]): Promise<boolean> {
  const logger = new Logger('Shutdown')
  let clean = true
  for (const { name, budgetMs, run } of phases) {
    try {
      await withTimeout(run(), budgetMs, `shutdown ${name}`)
    } catch (error: unknown) {
      clean = false
      const kind = error instanceof Error ? error.name : typeof error
      logger.error(`The shutdown phase "${name}" did not end well (${kind})`)
    }
  }
  return clean
}
