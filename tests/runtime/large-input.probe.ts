// Run by large-input.spec.ts in a Node of its own, started with `--no-regexp-optimization`: it hands
// a few MiB to every check that reads text of that size, and prints what each one answered
// First: the modules below read the configuration when they are loaded
import '../helpers/env.js'

import { ValidationError } from '../../src/common/errors.js'
import type { AppConfig } from '../../src/config/env.schema.js'
import { MediaResolverService } from '../../src/services/media-resolver.service.js'
import { SendMessageBody } from '../../src/types/messages.dto.js'
import { sanitizeRaw } from '../../src/whatsapp/mappers.js'
import type { SessionManager } from '../../src/whatsapp/session-manager.service.js'

// Enough characters to exhaust the backtracking stack of an unoptimized repetition
const SIZE = 6 * 1024 * 1024
const large = 'A'.repeat(SIZE)

const service = new MediaResolverService(
  { MAX_MEDIA_BYTES: SIZE, MEDIA_FETCH_CONCURRENCY: 1 } as unknown as AppConfig,
  {} as unknown as SessionManager
)

const nameOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error)

async function inline(base64: string): Promise<string> {
  try {
    await service.resolve('s', { base64, mimetype: 'a/b' })
    return 'accepted'
  } catch (error: unknown) {
    return error instanceof ValidationError ? 'refused' : nameOf(error)
  }
}

function attempt(check: () => string): string {
  try {
    return check()
  } catch (error: unknown) {
    return nameOf(error)
  }
}

const dated = (field: 'startTime' | 'endTime'): string =>
  attempt(() => {
    const event = { to: '5215500000001', type: 'event', name: 'e' }
    const body = {
      ...event,
      startTime: '2030-01-01T00:00:00Z',
      [field]: `2030-01-01T00:00:00.${'1'.repeat(SIZE)}Z`
    }
    return SendMessageBody.safeParse(body).success ? 'accepted' : 'refused'
  })

// A string of a send with a length limit of its own, which does not keep its checks from running
const mimetype = (): string =>
  attempt(() => {
    const source = { base64: 'AAAA', mimetype: `a/b;a=${large}` }
    const body = { to: '5215500000001', type: 'media', source }
    return SendMessageBody.safeParse(body).success ? 'accepted' : 'refused'
  })

const omittedOr = (value: string): string =>
  attempt(() =>
    sanitizeRaw({ value }, 100)?.['value'] === `[omitted:${value.length}]` ? 'omitted' : 'kept'
  )

async function main(): Promise<void> {
  const answers = {
    // The flag is what makes the rest meaningful: a V8 that ignored it would pass every check
    unoptimizedRepetition: attempt(() => String(/^[a-z]+(?:probe)?$/i.test(large))),
    base64: await inline(large),
    notBase64: await inline(`${large}!AAA`),
    rawBlob: omittedOr(large),
    rawDataUri: omittedOr(`data:image/jpeg;base64,${large}`),
    mimetype: mimetype(),
    startTime: dated('startTime'),
    endTime: dated('endTime')
  }
  process.stdout.write(JSON.stringify(answers))
}

void main()
