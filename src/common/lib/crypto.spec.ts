import {
  API_KEY_PREFIX,
  generateApiKey,
  generateToken,
  keyedDigest,
  safeEqual,
  sha256Hex,
  signWebhook,
  signWebhookV2,
  stableUuid
} from './crypto.js'

describe('sha256Hex', () => {
  it('hashes to the known digest', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
  })
})

describe('generateToken', () => {
  it('returns 43 url-safe characters that differ every time', () => {
    const token = generateToken()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(generateToken()).not.toBe(token)
  })
})

describe('generateApiKey', () => {
  it('returns a wgk_ key with its sha256 and a display prefix', () => {
    const key = generateApiKey()
    expect(key.raw).toMatch(/^wgk_[A-Za-z0-9_-]{43}$/)
    expect(key.hash).toBe(sha256Hex(key.raw))
    expect(key.prefix).toBe(key.raw.slice(0, 8))
    expect(key.prefix.startsWith(API_KEY_PREFIX)).toBe(true)
  })
})

describe('safeEqual', () => {
  it('compares strings of any length', () => {
    expect(safeEqual('secret', 'secret')).toBe(true)
    expect(safeEqual('secret', 'secreT')).toBe(false)
    expect(safeEqual('short', 'a much longer string')).toBe(false)
  })
})

describe('signWebhookV2', () => {
  const headers = { timestamp: '1767225600', deliveryId: 'd_1', event: 'message', seq: '7' }
  const body = '{"id":"evt_1","seq":7}'

  it('refuses an empty secret', () => {
    expect(() => signWebhookV2('', headers, body)).toThrow(RangeError)
  })

  // Computed outside the code under test:
  // printf 'v2\n1767225600\nd_1\nmessage\n7\n{"id":"evt_1","seq":7}' | openssl dgst -sha256 -hmac whsec_vector
  it('matches the vector of the documentation, which the receivers verify against', () => {
    expect(signWebhookV2('whsec_vector', headers, body)).toBe(
      'sha256=dae489953a22166efc78e5b8977f2a94b2c498827e373f2d45d486ef6e00eeed'
    )
  })

  it.each(['timestamp', 'deliveryId', 'event', 'seq'] as const)('covers the %s', name => {
    expect(signWebhookV2('key', { ...headers, [name]: 'other' }, body)).not.toBe(
      signWebhookV2('key', headers, body)
    )
  })

  it('does not take a value moved from one header to the next', () => {
    expect(
      signWebhookV2('key', { ...headers, deliveryId: 'd_1.message', event: '' }, body)
    ).not.toBe(signWebhookV2('key', { ...headers, deliveryId: 'd_1', event: 'message' }, body))
  })
})

describe('signWebhook', () => {
  it('refuses an empty secret', () => {
    expect(() => signWebhook('', 1, 'x')).toThrow(RangeError)
  })

  // Computed outside the code under test:
  // printf '1767225600.{"id":"evt_1","seq":7}' | openssl dgst -sha256 -hmac whsec_vector
  it('matches the vector of the TDD, which the receivers verify against', () => {
    expect(signWebhook('whsec_vector', 1767225600, '{"id":"evt_1","seq":7}')).toBe(
      'sha256=4e7cd92215110c8a5c9eaefa53663c809c974cb2a6ebebc753d9acc29a849b32'
    )
  })

  it('signs timestamp and body with HMAC-SHA256', () => {
    // openssl: printf '1700000000.{"a":1}' | openssl dgst -sha256 -hmac key
    expect(signWebhook('key', 1700000000, '{"a":1}')).toMatch(/^sha256=[0-9a-f]{64}$/)
    expect(signWebhook('key', 1700000000, '{"a":1}')).toBe(
      signWebhook('key', 1700000000, '{"a":1}')
    )
    expect(signWebhook('key', 1700000001, '{"a":1}')).not.toBe(
      signWebhook('key', 1700000000, '{"a":1}')
    )
    expect(signWebhook('other', 1700000000, '{"a":1}')).not.toBe(
      signWebhook('key', 1700000000, '{"a":1}')
    )
  })
})

describe('keyedDigest', () => {
  const digest = (secret: string, purpose: string, value: string): string =>
    keyedDigest(secret, purpose, value)

  it('is stable for the same secret, purpose and value', () => {
    expect(digest('s', 'p', 'v')).toBe(digest('s', 'p', 'v'))
    expect(digest('s', 'p', 'v')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes with any of the three, and is not a plain sha256 of the value', () => {
    const base = digest('s', 'p', 'v')

    expect(digest('other', 'p', 'v')).not.toBe(base)
    expect(digest('s', 'other', 'v')).not.toBe(base)
    expect(digest('s', 'p', 'other')).not.toBe(base)
    expect(base).not.toBe(sha256Hex('v'))
  })
})

describe('stableUuid', () => {
  it('gives the same uuid for the same value, and another for another', () => {
    expect(stableUuid('a')).toBe(stableUuid('a'))
    expect(stableUuid('a')).not.toBe(stableUuid('b'))
    expect(stableUuid('a')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })
})
