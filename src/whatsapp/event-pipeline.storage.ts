import type { StoredMessage } from '../database/models.js'
import type { NewStoredMessage } from '../database/repositories/messages.repository.js'
import { normalizeKeyword, OPT_OUT_TEXT_MAX_LENGTH } from '../services/send-policy.rules.js'
import { MessageDto } from '../types/dto.js'

// Longest raw text looked at for the policy when bodies are not stored: opt-out keywords are short
// words, and a text far longer than this cannot be one even with spaces around it
const POLICY_TEXT_RAW_MAX_LENGTH = 1024

// What a row keeps for the policy when bodies are not stored: the text as the policy compares it
// (so padding does not push a keyword out), or nothing when it cannot be a keyword
function policyTextOf(body: string): string | undefined {
  if (body.length === 0 || body.length > POLICY_TEXT_RAW_MAX_LENGTH) return undefined
  const normalized = normalizeKeyword(body)
  return normalized === '' || normalized.length > OPT_OUT_TEXT_MAX_LENGTH ? undefined : normalized
}

// What the row keeps of a message. Without bodies the text and the raw copy (which repeats it) are
// left out of the stored DTO, so a message replayed after a crash comes back without its text.
// `keepPolicyText` is false when nothing will ever clear the text again (no send policy provided)
export function toNewStoredMessage(
  sessionId: string,
  message: MessageDto,
  storeBodies: boolean,
  keepPolicyText: boolean
): NewStoredMessage {
  const policyText =
    keepPolicyText && !storeBodies && !message.fromMe ? policyTextOf(message.body) : undefined
  const dto = storeBodies ? message : { ...message, body: '', raw: undefined }
  return {
    id: message.id,
    sessionId,
    chatId: message.chatId,
    direction: message.fromMe ? 'out' : 'in',
    fromMe: message.fromMe,
    type: message.type,
    body: storeBodies ? message.body : null,
    hasMedia: message.hasMedia,
    ack: message.ack,
    sentAt: new Date(message.sentAt),
    receivedAt: new Date(message.receivedAt),
    ...(message.origin && { origin: message.origin }),
    // Without bodies the text is gone after a crash, and with it an opt-out the policy had not seen
    ...(policyText !== undefined && { policyText }),
    // The DTO was built by the mappers; JSON round trip drops the `undefined` keys Prisma refuses
    dto: JSON.parse(JSON.stringify(dto)) as NewStoredMessage['dto']
  }
}

// undefined when the stored JSON no longer fits the DTO (written by another version of the gateway)
// The ack comes from its column: `dto` keeps the one of the moment the message was stored (or of a
// late copy of it), while the column only moves forward with every `message_ack`
export function toMessageDto(row: StoredMessage): MessageDto | undefined {
  const parsed = MessageDto.safeParse(row.dto)
  return parsed.success ? { ...parsed.data, ack: row.ack } : undefined
}
