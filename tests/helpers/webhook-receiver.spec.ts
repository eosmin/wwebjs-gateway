import { createHmac } from 'node:crypto'

import {
  OrderedConsumer,
  type ReceivedEvent,
  WebhookReceiver,
  verifySignature
} from './webhook-receiver.js'

const SECRET = 'whsec_vector'
const NOW = 1767225600
const BODY = '{"id":"evt_1","seq":7}'
// The reference vector of docs/webhooks.md
const VECTOR = 'sha256=dae489953a22166efc78e5b8977f2a94b2c498827e373f2d45d486ef6e00eeed'

const options = { toleranceSeconds: 300, nowSeconds: NOW }
const headers = (over: Record<string, string> = {}) => ({
  'x-gateway-timestamp': String(NOW),
  'x-gateway-delivery': 'd_1',
  'x-gateway-event': 'message',
  'x-gateway-seq': '7',
  'x-gateway-signature-v2': VECTOR,
  ...over
})

// The signature as docs/webhooks.md describes it, computed here and not by the gateway
const signature = (secret: string, values: readonly string[]) =>
  `sha256=${createHmac('sha256', secret)
    .update(['v2', ...values].join('\n'))
    .digest('hex')}`

describe('verifySignature', () => {
  it('accepts the reference vector of the documentation', () => {
    expect(verifySignature(SECRET, headers(), BODY, options)).toEqual({ ok: true })
  })

  it.each([
    ['another secret', () => verifySignature('whsec_other', headers(), BODY, options)],
    ['a changed body', () => verifySignature(SECRET, headers(), `${BODY} `, options)],
    [
      'a signature of another timestamp',
      () =>
        verifySignature(SECRET, headers({ 'x-gateway-timestamp': String(NOW + 1) }), BODY, options)
    ],
    [
      'another delivery id',
      () => verifySignature(SECRET, headers({ 'x-gateway-delivery': 'd_2' }), BODY, options)
    ],
    [
      'another event',
      () => verifySignature(SECRET, headers({ 'x-gateway-event': 'ping' }), BODY, options)
    ],
    [
      'another seq',
      () => verifySignature(SECRET, headers({ 'x-gateway-seq': '8' }), BODY, options)
    ],
    [
      'a signature that is not hex',
      () =>
        verifySignature(SECRET, headers({ 'x-gateway-signature-v2': 'sha256=zz' }), BODY, options)
    ],
    [
      'a signature cut short',
      () =>
        verifySignature(
          SECRET,
          headers({ 'x-gateway-signature-v2': VECTOR.slice(0, 20) }),
          BODY,
          options
        )
    ],
    [
      'another scheme',
      () =>
        verifySignature(
          SECRET,
          headers({ 'x-gateway-signature-v2': VECTOR.replace('sha256=', 'md5=') }),
          BODY,
          options
        )
    ]
  ])('refuses %s', (_name, verify) => {
    expect(verify().ok).toBe(false)
  })

  it('refuses a request without its headers', () => {
    expect(verifySignature(SECRET, {}, BODY, options).ok).toBe(false)
    const { 'x-gateway-signature-v2': first, ...stripped } = headers()
    // The first signature alone, still valid, is not enough: removing the second is not a way in
    expect(
      verifySignature(SECRET, { ...stripped, 'x-gateway-signature': first }, BODY, options)
    ).toEqual({ ok: false, reason: 'missing header' })
  })

  const signedAt = (timestamp: number) =>
    headers({
      'x-gateway-timestamp': String(timestamp),
      'x-gateway-signature-v2': signature(SECRET, [String(timestamp), 'd_1', 'message', '7', BODY])
    })

  it('refuses a timestamp past the tolerance, old or in the future, even with a valid signature', () => {
    expect(verifySignature(SECRET, signedAt(NOW - 301), BODY, options).ok).toBe(false)
    expect(verifySignature(SECRET, signedAt(NOW + 301), BODY, options).ok).toBe(false)
    expect(verifySignature(SECRET, signedAt(NOW - 300), BODY, options).ok).toBe(true)
  })
})

const event = (seq: number, deliveryId = `d${seq}`, sessionId = 's1'): ReceivedEvent => ({
  deliveryId,
  event: 'message',
  sessionId,
  seq,
  data: {},
  envelope: {}
})
const seqs = (events: ReceivedEvent[]) => events.map(item => item.seq)

describe('OrderedConsumer', () => {
  it('hands events over in seq order however they arrive', () => {
    const consumer = new OrderedConsumer()

    expect(seqs(consumer.accept(event(3)))).toEqual([])
    expect(seqs(consumer.accept(event(2)))).toEqual([])
    expect(consumer.pending('s1')).toEqual([2, 3])
    expect(seqs(consumer.accept(event(1)))).toEqual([1, 2, 3])
    expect(consumer.pending('s1')).toEqual([])
  })

  it('does not handle a delivery twice, and says it is a repeat', () => {
    const consumer = new OrderedConsumer()
    consumer.accept(event(1))

    expect(consumer.isRepeat('d1')).toBe(true)
    expect(consumer.accept(event(1))).toEqual([])
    expect(consumer.accept(event(1, 'another-delivery'))).toEqual([])
  })

  it('keeps a session apart from another', () => {
    const consumer = new OrderedConsumer()

    expect(seqs(consumer.accept(event(1, 'a', 's1')))).toEqual([1])
    expect(seqs(consumer.accept(event(1, 'b', 's2')))).toEqual([1])
    expect(seqs(consumer.accept(event(3, 'c', 's2')))).toEqual([])
    expect(seqs(consumer.accept(event(2, 'd', 's1')))).toEqual([2])
  })

  it('lets a ping through at once, outside the sequence', () => {
    const consumer = new OrderedConsumer()

    expect(seqs(consumer.accept({ ...event(0), event: 'ping' }))).toEqual([0])
    expect(seqs(consumer.accept(event(1)))).toEqual([1])
  })

  it('starts at the first event that arrives when told so', () => {
    const consumer = new OrderedConsumer('first-seen')

    expect(seqs(consumer.accept(event(57)))).toEqual([57])
    expect(seqs(consumer.accept(event(59)))).toEqual([])
    expect(seqs(consumer.accept(event(58)))).toEqual([58, 59])
  })

  // A webhook with a filter never sees the seq of the events it did not ask for
  it('does not wait for gaps when it is not ordered, and still drops repeats', () => {
    const consumer = new OrderedConsumer(1, false)

    expect(seqs(consumer.accept(event(5)))).toEqual([5])
    expect(seqs(consumer.accept(event(9)))).toEqual([9])
    expect(consumer.accept(event(9))).toEqual([])
  })

  it('can start from a seq other than 1', () => {
    const consumer = new OrderedConsumer(40)

    expect(seqs(consumer.accept(event(40)))).toEqual([40])
  })
})

describe('WebhookReceiver', () => {
  const sign = (body: string, secret = SECRET, delivery = 'd1') => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    return {
      'x-gateway-timestamp': timestamp,
      'x-gateway-delivery': delivery,
      'x-gateway-event': 'message',
      'x-gateway-seq': '1',
      'x-gateway-signature-v2': signature(secret, [timestamp, delivery, 'message', '1', body])
    }
  }
  const envelope = (seq: number) =>
    JSON.stringify({ id: `evt_${seq}`, event: 'message', sessionId: 's1', seq, data: {} })
  let receiver: WebhookReceiver
  const post = async (body: string, extra: Record<string, string>): Promise<number> =>
    (await fetch(receiver.address, { method: 'POST', body, headers: extra })).status

  beforeEach(async () => {
    receiver = new WebhookReceiver({ secret: SECRET })
    await receiver.start()
  })
  afterEach(() => receiver.stop())

  it('answers 200 to a valid delivery and hands it over', async () => {
    const body = envelope(1)

    expect(await post(body, sign(body))).toBe(200)

    expect(receiver.handled.map(item => item.seq)).toEqual([1])
  })

  it('answers 401 to a signature of another secret and handles nothing', async () => {
    const body = envelope(1)

    expect(await post(body, sign(body, 'whsec_other'))).toBe(401)

    expect(receiver.handled).toEqual([])
    expect(receiver.rejected).toHaveLength(1)
  })

  it('answers 200 to a repeat and handles it once', async () => {
    const body = envelope(1)
    const headers = sign(body)

    expect(await post(body, headers)).toBe(200)
    expect(await post(body, headers)).toBe(200)

    expect(receiver.handled).toHaveLength(1)
  })

  it('holds an event until the ones before it arrive', async () => {
    const second = envelope(2)
    await post(second, sign(second, SECRET, 'd2'))
    expect(receiver.handled).toEqual([])
    expect(receiver.pending('s1')).toEqual([2])

    const first = envelope(1)
    await post(first, sign(first))

    expect(receiver.handled.map(item => item.seq)).toEqual([1, 2])
  })

  it('answers the failures it was told to, after verifying, and then recovers', async () => {
    const body = envelope(1)
    const headers = sign(body)
    receiver.failNext(503, 500)

    expect([
      await post(body, headers),
      await post(body, headers),
      await post(body, headers)
    ]).toEqual([503, 500, 200])
    expect(receiver.handled).toHaveLength(1)
  })

  it('answers one status to every request while it is told to, and then recovers', async () => {
    const body = envelope(1)
    const headers = sign(body)
    receiver.failAll(500)

    expect([await post(body, headers), await post(body, headers)]).toEqual([500, 500])
    expect(receiver.handled).toEqual([])
    receiver.failAll(undefined)

    expect(await post(body, headers)).toBe(200)
    expect(receiver.handled).toHaveLength(1)
  })

  it('holds a verified request open while it hangs and answers 504 when it stops', async () => {
    const body = envelope(1)
    const headers = sign(body)
    receiver.hang(true)

    const waiting = post(body, headers)
    await receiver.whenHeld(1)
    expect(receiver.hung).toBe(1)
    expect(receiver.peakHung).toBe(1)
    receiver.hang(false)

    expect(await waiting).toBe(504)
    expect(receiver.hung).toBe(0)
    expect(receiver.handled).toEqual([])
  })

  it('answers 401 to a bad signature before it fails or hangs, and leaves the queued failures alone', async () => {
    const body = envelope(1)
    const good = sign(body)
    receiver.failNext(503)
    receiver.failAll(500)
    receiver.hang(true)

    expect(await post(body, sign(body, 'whsec_other'))).toBe(401)
    receiver.hang(false)
    expect(await post(body, good)).toBe(503)
    expect(await post(body, good)).toBe(500)
  })

  it('lists the deliveries it answered 2xx, repeats included', async () => {
    const body = envelope(1)
    const headers = sign(body)
    receiver.failNext(500)

    await post(body, headers)
    await post(body, headers)
    await post(body, headers)

    expect(receiver.acknowledged).toEqual(['d1', 'd1'])
    expect(receiver.handled).toHaveLength(1)
  })

  it('stops while a request is held without waiting for it', async () => {
    const body = envelope(1)
    receiver.hang(true)
    const waiting = post(body, sign(body)).catch(() => 0)
    await receiver.whenHeld(1)

    await receiver.stop()

    expect(await waiting).toBe(0)
  })

  it('does not hold a request it refused for its signature', async () => {
    const body = envelope(1)
    receiver.hang(true)

    expect(await post(body, sign(body, 'whsec_other'))).toBe(401)
    expect(receiver.hung).toBe(0)
  })

  it('answers 400 to a body that is not an event', async () => {
    const body = 'not json'

    expect(await post(body, sign(body))).toBe(400)
  })

  it('follows a rotated secret', async () => {
    const body = envelope(1)
    receiver.secret = 'whsec_rotated'

    expect(await post(body, sign(body))).toBe(401)
    expect(await post(body, sign(body, 'whsec_rotated'))).toBe(200)
  })
})
