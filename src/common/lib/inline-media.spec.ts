import { servedMedia } from './inline-media.js'

const bytes = (...parts: (string | number[])[]): Buffer =>
  Buffer.concat(
    parts.map(part => (typeof part === 'string' ? Buffer.from(part) : Buffer.from(part)))
  )

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0])

// The first bytes of each format, enough to be recognised
const SAMPLES: Readonly<Record<string, Buffer>> = {
  'image/jpeg': JPEG,
  'image/png': bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/gif': bytes('GIF89a'),
  'image/webp': bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '),
  'video/mp4': bytes([0, 0, 0, 0x18], 'ftypisom'),
  'audio/ogg': bytes('OggS', [0, 2]),
  'audio/mpeg': bytes('ID3', [3, 0])
}

const sampleFor = (mimetype: string): Buffer =>
  SAMPLES[mimetype.split(';')[0]?.trim().toLowerCase() ?? ''] ?? JPEG

// The type it is served inline under, or undefined for a download
const inlineMediaType = (mimetype: string, data: Buffer): string | undefined => {
  const served = servedMedia(mimetype, data)
  return served.disposition === 'inline' ? served.type : undefined
}

describe('servedMedia', () => {
  it('names a PDF but hands it over as a download', () => {
    expect(servedMedia('Application/PDF; x=1', Buffer.from('%PDF-1.7'))).toEqual({
      type: 'application/pdf',
      disposition: 'attachment'
    })
  })

  it.each(['text/html', 'application/pdf', 'image/png'])(
    'hands %j with other bytes over as opaque bytes',
    mimetype => {
      expect(servedMedia(mimetype, Buffer.from('<html>'))).toEqual({
        type: 'application/octet-stream',
        disposition: 'attachment'
      })
    }
  )

  it.each([
    ['image/jpeg', 'image/jpeg'],
    ['Image/JPEG', 'image/jpeg'],
    ['  image/png  ', 'image/png'],
    ['audio/ogg; codecs=opus', 'audio/ogg'],
    ['audio/ogg;codecs=opus', 'audio/ogg'],
    ['AUDIO/OGG; Codecs="opus"', 'audio/ogg'],
    ['image/jpeg; charset=utf-8', 'image/jpeg'],
    ['video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/mp4'],
    ['audio/mpeg', 'audio/mpeg'],
    ['image/gif', 'image/gif'],
    ['image/webp', 'image/webp'],
    ['image/jpeg;x="a;text/html"', 'image/jpeg'],
    ['image/jpeg; q="a b"', 'image/jpeg'],
    ['image/jpeg; x=""', 'image/jpeg']
  ])('serves %j inline as %j, without the parameters of the sender', (mimetype, served) => {
    expect(inlineMediaType(mimetype, sampleFor(mimetype))).toBe(served)
  })

  it.each([
    'text/html',
    'text/html; x=image/jpeg',
    'text/html; charset=utf-8',
    'image/svg+xml',
    'application/octet-stream',
    'application/xhtml+xml',
    'application/javascript',
    'application/pdf',
    'image/jpeg-evil',
    'image/jpegx',
    'x-image/jpeg',
    'audio/ogg;;',
    'audio/ogg;',
    'audio/ogg; codecs',
    'audio/ogg; =opus',
    'audio/ogg; codecs=opus;;',
    'audio/ogg codecs=opus',
    'audio/ogg, text/html',
    'image/jpeg/extra',
    'image',
    '/',
    '',
    '   ',
    ';',
    'audio/ogg; codecs="opus',
    'text/html;x="image/jpeg"',
    'image/jpeg\t',
    'image/jpeg;\tq=1',
    'image/jpeg; x="a\\\\b"',
    '\u0130mage/jpeg',
    'image/jpeg; x="a"b'
  ])('hands %j over as a download', mimetype => {
    expect(inlineMediaType(mimetype, sampleFor(mimetype))).toBeUndefined()
  })

  it('refuses a type with a line break or any control character, so no header can be injected', () => {
    for (const mimetype of [
      'audio/ogg\r\nSet-Cookie: a=b',
      'image/jpeg\nx: y',
      'image/jpeg\u0000',
      'audio/ogg; codecs=opu\u0007s',
      'image/jpeg\u007f',
      'audio/ogg; codecs="a\r\nb"'
    ]) {
      expect(inlineMediaType(mimetype, sampleFor(mimetype))).toBeUndefined()
    }
  })

  it('accepts a type of exactly 200 characters and refuses one of 201', () => {
    const pad = (length: number): string =>
      `image/jpeg; x=${'a'.repeat(length - 'image/jpeg; x='.length)}`

    expect(inlineMediaType(pad(200), sampleFor('image/jpeg'))).toBe('image/jpeg')
    expect(inlineMediaType(pad(201), sampleFor('image/jpeg'))).toBeUndefined()
  })

  it('refuses a type that is not a string or is absurdly long', () => {
    expect(inlineMediaType(undefined as unknown as string, sampleFor(''))).toBeUndefined()
    expect(inlineMediaType(null as unknown as string, sampleFor(''))).toBeUndefined()
    expect(
      inlineMediaType(`audio/ogg; codecs=${'a'.repeat(300)}`, sampleFor('audio/ogg'))
    ).toBeUndefined()
  })

  // The sender chooses the type and the bytes: a type is only believed when the bytes are of it
  it.each(Object.keys(SAMPLES))('hands %j over as a download when the bytes are not that', type => {
    expect(inlineMediaType(type, Buffer.from('<html><script>x</script>'))).toBeUndefined()
    expect(inlineMediaType(type, Buffer.from('%PDF-1.7'))).toBeUndefined()
    expect(inlineMediaType(type, Buffer.alloc(0))).toBeUndefined()
  })

  it.each([
    ['MPEG-1 layer III', [0xff, 0xfb, 0x90, 0x00]],
    ['MPEG-2 layer III', [0xff, 0xf3, 0x90, 0x00]]
  ])('serves an mp3 with no ID3 tag inline (%s)', (_label, head) => {
    expect(inlineMediaType('audio/mpeg', Buffer.from(head))).toBe('audio/mpeg')
  })

  it.each([
    ['a JPEG', [0xff, 0xd8, 0xff]],
    ['a reserved layer', [0xff, 0xf9, 0x90]],
    ['a reserved version', [0xff, 0xeb, 0x90]],
    ['an invalid bit rate', [0xff, 0xfb, 0xf0]],
    ['a lone byte', [0xff]]
  ])('does not take %s for an mp3', (_label, head) => {
    expect(inlineMediaType('audio/mpeg', Buffer.from(head))).toBeUndefined()
  })
})
