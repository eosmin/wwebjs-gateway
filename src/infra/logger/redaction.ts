export const REDACTED = '[Redacted]'
const UNREADABLE = '[Unreadable]'
const CIRCULAR = '[Circular]'
const MAX_DEPTH = 8
// Bounds on what one log call can cost: the regexes below are quadratic on long runs of key-like text
const MAX_TEXT_LENGTH = 8192
const MAX_ENTRIES = 100
// Matched against the lowercased key without `-` and `_`, so `x-api-key`, `api_key` and `apiKey` agree
const SENSITIVE_FRAGMENTS = [
  'secret',
  'token',
  'password',
  'apikey',
  'authorization',
  'cookie',
  'signature',
  'privatekey',
  'credential',
  'pairing',
  'bearer'
]
// Too short to match as a fragment without catching harmless keys. `body`, `text` and `caption` are the
// content of a message, which is never logged.
const SENSITIVE_KEYS = new Set(['otp', 'jwt', 'body', 'text', 'caption'])

// The only fields of a logged object that are written (TDD §11): identifiers of ours, kinds, counts
// and times. A message object has far more fields with content or people in them, and WhatsApp Web
// adds new ones, so what is not listed is left out. No id of a chat, a message or a person: each
// carries a phone number. `code` is not here either: the data of a pairing code event is `{ code }`.
const LOGGABLE_FIELDS: ReadonlySet<string> = new Set([
  'context',
  'responseTime',
  'sessionId',
  'hookId',
  'webhookId',
  'deliveryId',
  'jobId',
  'requestId',
  'event',
  'type',
  'status',
  'statusCode',
  'seq',
  'ack',
  'timestamp',
  'sentAt',
  'receivedAt',
  'fromMe',
  'hasMedia',
  'attempt',
  'count',
  'durationMs'
])
// What is written of an error besides its causes; anything else it carries (`data`, `meta`,
// `response`) can hold the message that was being worked on
const ERROR_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'name',
  'message',
  'stack',
  'cause',
  'errors',
  'aggregateErrors',
  'code',
  'errno',
  'syscall',
  'status',
  'statusCode'
])
// Headers that say how a request travelled. `referer`, `idempotency-key` and whatever a caller
// invents can carry content
const LOGGABLE_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'user-agent',
  'accept',
  'content-type',
  'content-length',
  'x-request-id',
  'x-forwarded-for',
  'x-forwarded-proto',
  'retry-after',
  'idempotent-replayed'
])

// Prisma prints the data of a query it refuses as invalid, the message being stored included
const QUOTING_ERROR = 'PrismaClientValidationError'
const QUOTING_MESSAGE = `${REDACTED} (a Prisma validation error quotes the data it refused)`
const STACK_FRAME = /^\s+at .*(?::\d+:\d+\)?|\(native\)|<anonymous>\)?)$/
const MAX_CAUSES = 8

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, '')
  return (
    SENSITIVE_KEYS.has(normalized) ||
    SENSITIVE_FRAGMENTS.some(fragment => normalized.includes(fragment)) ||
    normalized.startsWith('qr') ||
    normalized.endsWith('qr')
  )
}

// The router decodes the path before it matches, so `hooks`, `inbound` and the token reach the route with any
// of their characters percent-encoded. Each letter of a segment therefore matches itself or its `%XX`; the
// flag `i` covers the case of the letters and of the hex digits.
function encodedLiteral(word: string): string {
  return [...word]
    .map(letter => `(?:${letter}|%${letter.charCodeAt(0).toString(16).padStart(2, '0')})`)
    .join('')
}

const PATH_SEPARATOR = '(?:\\/|%2F)'
// The token runs to the next real separation: `/`, `?`, `#`, a space or a quote. A `%2F` inside it counts as
// part of the token, because the router decodes it to a slash within the same parameter; redacting more than
// a valid token (which never holds `%`) is the safe side.
const INBOUND_TOKEN_PATH = new RegExp(
  `(${encodedLiteral('hooks')}${PATH_SEPARATOR}${encodedLiteral('inbound')}${PATH_SEPARATOR})[^/?#\\s"']+`,
  'gi'
)

// Only the inbound hook token, with no length bound: for text that goes back to a client, where truncating
// would change the message
export function scrubInboundToken(text: string): string {
  return text.replace(INBOUND_TOKEN_PATH, `$1${REDACTED}`)
}

// Secrets that travel inside a string: a log line, an error message, a URL
const TEXT_PATTERNS: readonly [RegExp, string][] = [
  [INBOUND_TOKEN_PATH, `$1${REDACTED}`],
  [/\b(Bearer|Basic|Digest)\s+[^\s"',;]+/gi, `$1 ${REDACTED}`],
  [/\bwgk_[\w-]+/g, REDACTED],
  // WhatsApp Web QR payloads start with a ref and a key: `2@...`
  [/\b2@[\w+/=,-]{8,}/g, REDACTED],
  // Credentials inside a connection string: redis://user:pass@host
  [/(?<![\w+.-])([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:@/]*:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  // Starts only where a word starts (the lookbehind), so a long run of word characters is scanned once
  [
    /(?<![\w-])([\w-]{0,64}(?:secret|token|password|api[-_]?key|authorization|signature)[\w-]{0,64}["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"',;&]+)/gi,
    `$1${REDACTED}`
  ]
]

export function scrubText(text: string): string {
  const bounded =
    text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…[truncated]` : text
  return TEXT_PATTERNS.reduce((scrubbed, [pattern, replacement]) => {
    return scrubbed.replace(pattern, replacement)
  }, bounded)
}

function read(source: () => unknown): unknown {
  try {
    return source()
  } catch {
    return UNREADABLE
  }
}

function entriesOf(value: object): [string, unknown][] {
  const record = value as Record<string, unknown>
  return Object.keys(value).map((key): [string, unknown] => [key, read(() => record[key])])
}

function describeError(error: Error): [string, unknown][] {
  const entries: [string, unknown][] = [
    ['type', read(() => error.name)],
    ['message', read(() => error.message)],
    ['stack', read(() => error.stack)]
  ]
  const cause = read(() => error.cause)
  if (cause !== undefined) entries.push(['cause', cause])
  if (error instanceof AggregateError) entries.push(['errors', error.errors])
  return entries
}

// Whether the error, or one it was caused by, quotes data in its message. pino joins the messages
// and the stacks of the causes into those of the error, so one of them taints the whole; a chain
// too long to be followed counts as tainted. The stack is looked at too: `Logger.error(message,
// stack)` of Nest hands pino a new error that kept nothing else of the first
function quotesData(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error)) return false
  if (depth > MAX_CAUSES) return true
  const stack = read(() => error.stack)
  return (
    read(() => error.name) === QUOTING_ERROR ||
    (typeof stack === 'string' && stack.startsWith(QUOTING_ERROR)) ||
    quotesData(
      read(() => error.cause),
      depth + 1
    )
  )
}

// Where it happened, without what it said
function framesOf(stack: unknown): string {
  if (typeof stack !== 'string') return QUOTING_ERROR
  const frames = stack.split('\n').filter(line => STACK_FRAME.test(line))
  return [QUOTING_ERROR, ...frames].join('\n')
}

function withoutQuotedData(entries: [string, unknown][]): [string, unknown][] {
  return entries.map(([key, entry]): [string, unknown] => {
    if (key === 'message') return [key, QUOTING_MESSAGE]
    if (key === 'stack') return [key, framesOf(entry)]
    return [key, entry]
  })
}

// The fields of an object that are written; every one when there is no list, which only the
// serialized request, response and headers get, after their own lists
type FieldList = ReadonlySet<string> | undefined

function entriesFor(value: object, fields: FieldList): [string, unknown][] {
  if (value instanceof Error) {
    const entries = [...entriesOf(value), ...describeError(value)]
    return fields !== undefined && quotesData(value) ? withoutQuotedData(entries) : entries
  }
  return value instanceof Map
    ? [...value]
        .slice(0, MAX_ENTRIES)
        .map(([key, entry]): [string, unknown] => [String(key), entry])
    : entriesOf(value)
}

// A key left out may be named only when it reads as the name of a field: one that holds spaces or
// a long number is data that happens to hold a word such as `secret`
const readsAsName = (key: string): boolean =>
  /^[A-Za-z_][\w-]{0,40}$/.test(key) && !/\d{5}/.test(key)

function copyValue(
  value: unknown,
  fields: FieldList,
  depth: number,
  ancestors: Set<object>
): unknown {
  if (typeof value === 'string') return scrubText(value)
  if (typeof value !== 'object' || value === null) return value
  if (value instanceof Date) return value
  if (value instanceof URL) return scrubText(value.href)
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[${value.constructor.name} ${value.byteLength} bytes]`
  }
  if (depth > MAX_DEPTH) return REDACTED
  if (ancestors.has(value)) return CIRCULAR

  ancestors.add(value)
  try {
    const walk = (entry: unknown): unknown => copyValue(entry, fields, depth + 1, ancestors)
    if (Array.isArray(value) || value instanceof Set) {
      const items = [...value]
      const redacted = items.slice(0, MAX_ENTRIES).map(walk)
      return items.length > MAX_ENTRIES
        ? [...redacted, `[+${items.length - MAX_ENTRIES} more]`]
        : redacted
    }
    // No prototype, so a key such as `__proto__` is stored as data instead of replacing the prototype
    const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    const listed = fields === undefined || !(value instanceof Error) ? fields : ERROR_FIELDS
    const omitted = new Set<string>()
    for (const [key, entry] of entriesFor(value, fields)) {
      if (isSensitiveKey(key) && (listed === undefined || readsAsName(key))) copy[key] = REDACTED
      else if (listed === undefined || listed.has(key)) copy[key] = walk(entry)
      else omitted.add(key)
    }
    // Their number only: a key can be a phone number or a text as well as a value
    if (omitted.size > 0) copy['omittedFields'] = omitted.size
    return copy
  } finally {
    ancestors.delete(value)
  }
}

// Copies the value with the content of every sensitive key replaced and every string scrubbed, at any
// depth. Errors become plain objects, bytes become a size, and what lies past the depth limit or loops
// back to an ancestor is censored. It never throws: a property that cannot be read is marked.
export function redactSensitive(value: unknown): unknown {
  return copyValue(value, undefined, 0, new Set())
}

// What is written of something a log call was given: as `redactSensitive`, and of its objects only
// the fields on the list (those of errors for an error)
export function loggableValue(value: unknown): unknown {
  return copyValue(value, LOGGABLE_FIELDS, 0, new Set())
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

// The `err` of a log line. Behind pino-http it comes serialized, a plain object that keeps the
// error under `raw`; a bare pino hands over the error itself. The serializer of pino takes whatever
// has a `message` for an error: what is not one is cut down like any other object
export function loggableError(serialized: unknown): unknown {
  if (serialized instanceof Error || !isRecord(serialized)) return loggableValue(serialized)
  const raw = serialized['raw']
  if (!(raw instanceof Error)) return loggableValue(raw ?? serialized)
  const entries = Object.entries({
    type: serialized['type'],
    message: serialized['message'],
    stack: serialized['stack']
  })
  for (const key in serialized) {
    if (!entries.some(([name]) => name === key)) entries.push([key, serialized[key]])
  }
  const quoted = quotesData(raw) || serialized['type'] === QUOTING_ERROR
  const copy: Record<string, unknown> = {}
  let omitted = 0
  for (const [key, entry] of quoted ? withoutQuotedData(entries) : entries) {
    if (isSensitiveKey(key) && readsAsName(key)) copy[key] = REDACTED
    else if (ERROR_FIELDS.has(key)) {
      copy[key] =
        key === 'aggregateErrors' && Array.isArray(entry)
          ? entry.slice(0, MAX_ENTRIES).map(loggableError)
          : loggableValue(entry)
    } else omitted += 1
  }
  return omitted > 0 ? { ...copy, omittedFields: omitted } : copy
}

function loggableHeaders(headers: unknown): unknown {
  if (!isRecord(headers)) return undefined
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]): [string, unknown][] => {
      if (isSensitiveKey(name) && readsAsName(name)) return [[name, REDACTED]]
      return LOGGABLE_HEADERS.has(name.toLowerCase()) ? [[name, redactSensitive(value)]] : []
    })
  )
}

// The path of a request without its query: a search text, a phone number or a token can be in any
// parameter, under any name
function loggablePath(url: unknown): unknown {
  if (typeof url !== 'string') return undefined
  const end = url.search(/[?#]/)
  return end === -1 ? scrubText(url) : `${scrubText(url.slice(0, end))}?${REDACTED}`
}

export function loggableRequest(serialized: unknown): unknown {
  if (!isRecord(serialized)) return undefined
  const { id, method, url, headers, remoteAddress, remotePort } = serialized
  return {
    id: redactSensitive(id),
    method,
    url: loggablePath(url),
    headers: loggableHeaders(headers),
    remoteAddress,
    remotePort
  }
}

export function loggableResponse(serialized: unknown): unknown {
  if (!isRecord(serialized)) return undefined
  const { statusCode, headers } = serialized
  return { statusCode, headers: loggableHeaders(headers) }
}
