import { parseMediaType } from './media-type.js'
import { sniffMimetype } from './mime.js'

// What the media endpoint serves under its own type. The sender of a message chooses its type and its
// bytes, so only formats a browser shows without running anything are served inline, and only under
// the bare type: the parameters the sender wrote (`; codecs=opus`) never reach the response header.
const INLINE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'video/mp4',
  'audio/ogg',
  'audio/mpeg'
])

// Named in the answer, so a consumer knows what it got, but never opened by the browser: a PDF viewer
// can run script, and whether the sandbox stops it depends on the browser
const DOWNLOAD_MEDIA_TYPES: ReadonlySet<string> = new Set(['application/pdf'])

// An MP3 without an ID3 tag begins with the header of a frame: the sync word, a version that is not
// the reserved one, layer III and a bit rate that exists
const isMp3Frame = (data: Buffer): boolean => {
  const [first, second = 0, third = 0] = data
  const synced = first === 0xff && (second & 0xe0) === 0xe0
  return synced && (second & 0x18) !== 0x08 && (second & 0x06) === 0x02 && (third & 0xf0) !== 0xf0
}

const hasBytesOf = (type: string, data: Buffer): boolean =>
  sniffMimetype(data) === type || (type === 'audio/mpeg' && isMp3Frame(data))

export interface ServedMedia {
  type: string
  disposition: 'inline' | 'attachment'
}

const OPAQUE: ServedMedia = { type: 'application/octet-stream', disposition: 'attachment' }

// How to serve the media of a message. It is a download of opaque bytes when its type is not a
// well-formed media type (a line break, a stray `;`, junk), is not one of the formats above, or is
// not what the first bytes say. Case and surrounding spaces are not part of the type.
export function servedMedia(mimetype: string, data: Buffer): ServedMedia {
  const bare = parseMediaType(mimetype)?.bare
  if (bare === undefined) return OPAQUE
  const inline = INLINE_MEDIA_TYPES.has(bare)
  if (!inline && !DOWNLOAD_MEDIA_TYPES.has(bare)) return OPAQUE
  if (!hasBytesOf(bare, data)) return OPAQUE
  return { type: bare, disposition: inline ? 'inline' : 'attachment' }
}
