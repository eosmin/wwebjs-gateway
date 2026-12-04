// What Redis answers to a command that needs memory once `maxmemory` is reached under `noeviction`.
// A script (BullMQ) is refused before its first write, so the whole step did not happen.
export const isRedisOutOfMemory = (error: unknown): boolean =>
  error instanceof Error &&
  error.name === 'ReplyError' &&
  error.message.startsWith('OOM command not allowed')
