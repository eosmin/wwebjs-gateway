// A purge that is one statement per table runs for as long as the table is big: past the query
// bound (ADR 0038) it is reported as failed, and past the server's own limit it is rolled back
// every time, so it could never finish. In batches each statement is short, and what a run
// removed before it failed stays removed: the next run goes on from there.
export const PURGE_BATCH_SIZE = 1000

// `find` reads the keys of at most `take` rows still to delete (the same condition every time);
// `remove` deletes those keys and says how many it deleted. Resolves with the total.
export async function purgeInBatches<Key>(
  find: (take: number) => Promise<Key[]>,
  remove: (keys: Key[]) => Promise<number>,
  batchSize: number = PURGE_BATCH_SIZE
): Promise<number> {
  let total = 0
  for (;;) {
    const keys = await find(batchSize)
    if (keys.length === 0) return total
    const removed = await remove(keys)
    total += removed
    // A short batch was the last. A batch that removed nothing was read again by another writer
    // (or is kept by a rule the read does not know): reading it again would only repeat it
    if (keys.length < batchSize || removed === 0) return total
  }
}
