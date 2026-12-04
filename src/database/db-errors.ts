import { Prisma } from '../generated/prisma/client.js'

const RECORD_NOT_FOUND = 'P2025'
const UNIQUE_VIOLATION = 'P2002'
const FOREIGN_KEY_VIOLATION = 'P2003'
const WRITE_CONFLICT = 'P2034'
// The database cannot be reached, closed the connection, or the pool or the operation timed out:
// the same write can work a moment later
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'P1001',
  'P1002',
  'P1008',
  'P1017',
  'P2024',
  // A transaction that expired or was closed under load; too many connections open
  'P2028',
  'P2037',
  WRITE_CONFLICT
])
// Postgres error codes (SQLSTATE) that waiting cures: a lost connection (class 08, the codes below), a
// serialization failure or deadlock, no connection slot left, a server that is shutting down or
// starting, a lock that was not available
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set([
  // connection_exception, connection_does_not_exist, connection_failure,
  // sqlclient_unable_to_establish_sqlconnection, transaction_resolution_unknown (a protocol
  // violation, 08P01, or a rejected connection, 08004, would fail again)
  '08000',
  '08001',
  '08003',
  '08006',
  '08007',
  '40001',
  '40P01',
  '53300',
  '55P03',
  '57P01',
  '57P02',
  '57P03'
])
// The errors Node gives for a socket that dropped, timed out or could not resolve the host
const TRANSIENT_SOCKET_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN'
])
// Of those, the ones where the statement certainly did not take effect: nothing was sent (the
// connection could not be opened, the pool had no connection), or the database rolled it back. A
// connection that drops while a statement or its COMMIT is in flight is not here: the write may have
// been committed, and a write that is not idempotent must not run again.
// (P1001 and P1002 are not here: with a driver adapter they can wrap a connection reset in the middle of
// a statement. A connection that could not be opened at all is a PrismaClientInitializationError.)
const RETRY_SAFE_CODES: ReadonlySet<string> = new Set(['P2024', 'P2034', 'P2037'])
const RETRY_SAFE_SQLSTATES: ReadonlySet<string> = new Set([
  // sqlclient_unable_to_establish_sqlconnection, serialization failure, deadlock, no connection
  // slot left, lock not available, the server is starting up
  '08001',
  '40001',
  '40P01',
  '53300',
  '55P03',
  '57P03'
])
const RETRY_SAFE_SOCKET_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'EAI_AGAIN'])
// What pg and its pool throw when the server does not answer. The driver adapter lets them through as
// plain errors with no code, so the exact message is what tells them apart (pg 8, pg-pool 3). The
// frozen-Postgres chaos suite gets them from a paused server, so an upgrade that renames them fails it.
// No connection was given to the statement: it was never sent
const NOT_SENT_MESSAGES: ReadonlySet<string> = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout'
])
// The statement may have reached the server, and may still run there
const OUTCOME_UNKNOWN_MESSAGES: ReadonlySet<string> = new Set([
  'Query read timeout',
  'Connection terminated unexpectedly',
  // The connection died between two statements of a transaction
  'Client has encountered a connection error and is not queryable'
])
// How far down a chain of `cause` the code is looked for
const MAX_CAUSE_DEPTH = 5

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
}

// An update or delete that matched no row
export const isRecordNotFound = (error: unknown): boolean => hasCode(error, RECORD_NOT_FOUND)

export const isUniqueViolation = (error: unknown): boolean => hasCode(error, UNIQUE_VIOLATION)

// A write that points at a row that does not exist (or no longer does)
export const isForeignKeyViolation = (error: unknown): boolean =>
  hasCode(error, FOREIGN_KEY_VIOLATION)

// A transaction that lost to a concurrent one (serializable isolation); running it again is safe
export const isSerializationFailure = (error: unknown): boolean => hasCode(error, WRITE_CONFLICT)

// A failure that waiting can cure (the connection dropped, the pool was exhausted), as opposed to
// one that would fail again (a constraint, a bad value)
export const isTransientDbError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientInitializationError ||
  (error instanceof Prisma.PrismaClientKnownRequestError && TRANSIENT_CODES.has(error.code)) ||
  databaseCodesOf(error).some(isTransientCode) ||
  isSilentServer(error)

// What the HTTP filter answers with 503: a failure of Prisma that waiting cures. Not any error that
// carries a socket code: an ECONNREFUSED from a webhook target or from Redis is not the database.
export function isDatabaseUnavailable(error: unknown): boolean {
  // A connection that cannot be opened for a reason waiting does not cure (bad credentials P1000, a
  // database that does not exist P1003) is a broken deployment, not an outage
  if (error instanceof Prisma.PrismaClientInitializationError) {
    return error.errorCode !== undefined && TRANSIENT_CODES.has(error.errorCode)
  }
  if (
    error instanceof Prisma.PrismaClientKnownRequestError ||
    error instanceof Prisma.PrismaClientUnknownRequestError
  ) {
    return isTransientDbError(error)
  }
  return isSilentServer(error)
}

// A transient failure after which the same write can run again with no risk of it counting twice. Use
// this, not `isTransientDbError`, to retry a write that is not idempotent (an increment, an insert
// without a unique key); `isTransientDbError` also covers a connection lost with the outcome unknown.
export function isRetrySafeDbError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) return true
  if (error instanceof Prisma.PrismaClientKnownRequestError && RETRY_SAFE_CODES.has(error.code)) {
    return true
  }
  // The outermost message of pg tells: a connection that was never had carries the end of the socket
  // as its cause
  const silence = silenceOf(error)
  if (silence !== undefined) return NOT_SENT_MESSAGES.has(silence)
  const codes = databaseCodesOf(error)
  // One code that leaves the outcome open is enough to make the whole error unsafe
  if (codes.some(code => isTransientCode(code) && !isRetrySafeCode(code))) return false
  return codes.some(isRetrySafeCode)
}

const isRetrySafeCode = (code: string): boolean =>
  RETRY_SAFE_SQLSTATES.has(code) || RETRY_SAFE_SOCKET_CODES.has(code)

const isTransientCode = (code: string): boolean =>
  TRANSIENT_SQLSTATES.has(code) || TRANSIENT_SOCKET_CODES.has(code)

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

// The error and what it wraps, outermost first
function chainOf(error: unknown): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined; depth++) {
    const record = asRecord(current)
    if (!record || seen.has(record)) break
    seen.add(record)
    chain.push(record)
    current = record.cause
  }
  return chain
}

const stringsOf = (candidates: unknown[]): string[] =>
  candidates.filter(candidate => typeof candidate === 'string')

// Every Postgres or socket code an error carries: raw SQL and the driver adapter put the SQLSTATE in
// `meta.code` or `meta.driverAdapterError.cause.originalCode`, a driver error in `code`, and a
// wrapper in `cause`
const databaseCodesOf = (error: unknown): string[] =>
  chainOf(error).flatMap(record => {
    const meta = asRecord(record.meta)
    const adapterCause = asRecord(asRecord(meta?.driverAdapterError)?.cause)
    return stringsOf([record.code, meta?.code, adapterCause?.originalCode])
  })

// The outermost message of pg for a server that does not answer, if the error carries one
const silenceOf = (error: unknown): string | undefined =>
  stringsOf(chainOf(error).map(record => record.message)).find(
    message => NOT_SENT_MESSAGES.has(message) || OUTCOME_UNKNOWN_MESSAGES.has(message)
  )

const isSilentServer = (error: unknown): boolean => silenceOf(error) !== undefined

// Runs a write that targets one row; a row that does not exist gives null instead of an error
export async function nullIfMissing<T>(write: Promise<T>): Promise<T | null> {
  try {
    return await write
  } catch (error) {
    if (isRecordNotFound(error)) return null
    throw error
  }
}
