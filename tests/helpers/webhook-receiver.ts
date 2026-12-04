import { createHmac, timingSafeEqual } from 'node:crypto'
import { type IncomingHttpHeaders, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

// The reference receiver of docs/webhooks.md (TDD §6.9): what a consumer of the gateway has to do,
// written against the contract of the documentation and not against the code of the gateway. It
// does not import the signer of the gateway on purpose: the integration suite proves that a
// receiver built from the documentation accepts what the gateway sends.
//
// - It verifies the signature over the raw bytes, in constant time, and refuses a timestamp that is
//   too old or too new (a captured request cannot be replayed later).
// - It tolerates redelivery: a delivery it already handled (`X-Gateway-Delivery`) is acknowledged
//   again and not handled twice.
// - It buffers by `seq`, per session, and hands events over in order, because retries reach it in no
//   particular order.

export interface VerifyOptions {
  toleranceSeconds: number
  nowSeconds: number
}

export type SignatureResult = { ok: true } | { ok: false; reason: string }

export function verifySignature(
  secret: string,
  headers: IncomingHttpHeaders,
  rawBody: string,
  options: VerifyOptions
): SignatureResult {
  // The second signature only: a receiver that also took the first one would accept a request whose
  // `X-Gateway-Delivery`, `Event` or `Seq` were changed on the way
  const timestampHeader = headers['x-gateway-timestamp']
  const deliveryHeader = headers['x-gateway-delivery']
  const eventHeader = headers['x-gateway-event']
  const seqHeader = headers['x-gateway-seq']
  const signatureHeader = headers['x-gateway-signature-v2']
  if (
    typeof timestampHeader !== 'string' ||
    typeof deliveryHeader !== 'string' ||
    typeof eventHeader !== 'string' ||
    typeof seqHeader !== 'string' ||
    typeof signatureHeader !== 'string'
  ) {
    return { ok: false, reason: 'missing header' }
  }
  const timestamp = Number(timestampHeader)
  if (!Number.isInteger(timestamp)) return { ok: false, reason: 'timestamp is not a number' }
  if (Math.abs(options.nowSeconds - timestamp) > options.toleranceSeconds) {
    return { ok: false, reason: 'timestamp outside the tolerance' }
  }
  if (!signatureHeader.startsWith('sha256=')) return { ok: false, reason: 'unknown scheme' }
  const signed = ['v2', timestampHeader, deliveryHeader, eventHeader, seqHeader, rawBody].join('\n')
  const expected = createHmac('sha256', secret).update(signed).digest()
  const given = Buffer.from(signatureHeader.slice('sha256='.length), 'hex')
  // timingSafeEqual throws on different lengths, which already tells nothing about the content
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'signature does not match' }
  }
  return { ok: true }
}

export interface ReceivedEvent {
  deliveryId: string
  event: string
  sessionId: string
  seq: number
  data: unknown
  // The envelope as the gateway sent it
  envelope: Record<string, unknown>
}

// Hands events over in `seq` order per session and never twice. `ping` (seq 0) is not part of the
// sequence of a session: it goes through at once.
//
// Waiting for the event before is only possible when the webhook receives every event (`*`): with a
// filter the `seq` of the events it does not want are missing, and a receiver that waited for them
// would wait for ever. `ordered: false` is for those webhooks: it drops repeats and nothing else.
// `firstSeq: 'first-seen'` starts the sequence at the first event that arrives. Do not use it for a
// burst: its deliveries reach the receiver in any order, and the ones below the first to arrive are
// then dropped as already handed over. Give the real first `seq`, or use `ordered: false`.
export class OrderedConsumer {
  private readonly seen = new Set<string>()
  private readonly next = new Map<string, number>()
  private readonly held = new Map<string, Map<number, ReceivedEvent>>()

  constructor(
    private readonly firstSeq: number | 'first-seen' = 1,
    private readonly ordered = true
  ) {}

  // True when it is a delivery handled before (the answer is still a success)
  isRepeat(deliveryId: string): boolean {
    return this.seen.has(deliveryId)
  }

  // The events that can be handed over now, in order
  accept(received: ReceivedEvent): ReceivedEvent[] {
    if (this.seen.has(received.deliveryId)) return []
    this.seen.add(received.deliveryId)
    if (received.seq === 0 || !this.ordered) return [received]
    const { sessionId, seq } = received
    const expected =
      this.next.get(sessionId) ?? (this.firstSeq === 'first-seen' ? seq : this.firstSeq)
    // Behind the sequence: a seq already handed over under another delivery id cannot come back
    if (seq < expected) return []
    const held = this.held.get(sessionId) ?? new Map<number, ReceivedEvent>()
    held.set(seq, received)
    this.held.set(sessionId, held)
    const released: ReceivedEvent[] = []
    let cursor = expected
    for (let event = held.get(cursor); event !== undefined; event = held.get(cursor)) {
      released.push(event)
      held.delete(cursor)
      cursor += 1
    }
    this.next.set(sessionId, cursor)
    return released
  }

  // What waits for an earlier event, by session
  pending(sessionId: string): number[] {
    return [...(this.held.get(sessionId)?.keys() ?? [])].sort((a, b) => a - b)
  }
}

export interface RejectedRequest {
  reason: string
  headers: IncomingHttpHeaders
}

export interface WebhookReceiverOptions {
  // The secret can be rotated while the receiver runs
  secret: string
  toleranceSeconds?: number
  firstSeq?: number | 'first-seen'
  // False for a webhook with a filter on its events (see OrderedConsumer)
  ordered?: boolean
  host?: string
  now?: () => number
}

// An HTTP server that behaves as the documentation says a receiver should. `failNext` makes the
// following requests answer an error after they were verified, to test the retries of the gateway.
export class WebhookReceiver {
  // Everything that reached the server, as it came
  readonly requests: { headers: IncomingHttpHeaders; body: string }[] = []
  // What was handed over, in order
  readonly handled: ReceivedEvent[] = []
  readonly rejected: RejectedRequest[] = []
  // The delivery id of every request answered 2xx, repeats included: what the gateway was told it
  // delivered. `handled` drops repeats, so only this shows a delivery sent again after a 200.
  readonly acknowledged: string[] = []
  // The most requests held open at once (see `hang`)
  peakHung = 0
  secret: string
  private readonly consumer: OrderedConsumer
  private readonly toleranceSeconds: number
  private readonly host: string
  private readonly now: () => number
  private server: Server | undefined
  private failures: number[] = []
  private failingWith: number | undefined
  private hanging = false
  // The requests that were verified and are held open (a receiver that does not answer)
  private held: ServerResponse[] = []
  private waiters: { count: number; resolve: () => void }[] = []
  address = ''

  constructor(options: WebhookReceiverOptions) {
    this.secret = options.secret
    this.consumer = new OrderedConsumer(options.firstSeq ?? 1, options.ordered ?? true)
    this.toleranceSeconds = options.toleranceSeconds ?? 300
    this.host = options.host ?? '127.0.0.1'
    this.now = options.now ?? (() => Date.now() / 1000)
  }

  // The next requests (after verification) answer these statuses, one each
  failNext(...statuses: number[]): void {
    this.failures.push(...statuses)
  }

  // Every request after verification answers this status until `failAll(undefined)`: a consumer that is
  // down for a while, as in a storm of 500s
  failAll(status: number | undefined): void {
    this.failingWith = status
  }

  // While on, a verified request is held open and never answered, as a tarpit does: the gateway gives
  // up on its own timeout. Turning it off answers the ones held with 504.
  hang(on: boolean): void {
    this.hanging = on
    if (on) return
    for (const response of this.held.splice(0)) {
      if (response.destroyed || response.writableEnded) continue
      response.statusCode = 504
      response.end()
    }
  }

  // Resolves when `count` verified requests are held open at once
  whenHeld(count: number): Promise<void> {
    if (this.hung >= count) return Promise.resolve()
    return new Promise(resolve => this.waiters.push({ count, resolve }))
  }

  // How many verified requests are held open right now
  get hung(): number {
    return this.held.filter(response => !response.destroyed && !response.writableEnded).length
  }

  pending(sessionId: string): number[] {
    return this.consumer.pending(sessionId)
  }

  async start(): Promise<string> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const status = this.receive(request.headers, Buffer.concat(chunks).toString('utf8'))
        if (status === 'hang') {
          this.held.push(response)
          this.peakHung = Math.max(this.peakHung, this.hung)
          this.waiters = this.waiters.filter(waiter => {
            if (this.hung < waiter.count) return true
            waiter.resolve()
            return false
          })
          return
        }
        response.statusCode = status
        response.end()
      })
    })
    this.server = server
    await new Promise<void>(resolve => server.listen(0, this.host, resolve))
    this.address = `http://${this.host}:${(server.address() as AddressInfo).port}`
    return this.address
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    this.held = []
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }

  // The status the receiver answers for one request
  private receive(headers: IncomingHttpHeaders, body: string): number | 'hang' {
    this.requests.push({ headers, body })
    const verified = verifySignature(this.secret, headers, body, {
      toleranceSeconds: this.toleranceSeconds,
      nowSeconds: this.now()
    })
    if (!verified.ok) {
      this.rejected.push({ reason: verified.reason, headers })
      return 401
    }
    if (this.hanging) return 'hang'
    const failure = this.failures.shift() ?? this.failingWith
    if (failure !== undefined) return failure
    const received = this.parse(headers, body)
    if (received === undefined) return 400
    // A repeat is acknowledged again: answering an error would only make the gateway send it once more
    this.handled.push(...this.consumer.accept(received))
    this.acknowledged.push(received.deliveryId)
    return 200
  }

  private parse(headers: IncomingHttpHeaders, body: string): ReceivedEvent | undefined {
    const deliveryId = headers['x-gateway-delivery']
    if (typeof deliveryId !== 'string') return undefined
    let envelope: unknown
    try {
      envelope = JSON.parse(body)
    } catch {
      return undefined
    }
    if (typeof envelope !== 'object' || envelope === null) return undefined
    const { event, sessionId, seq, data } = envelope as Record<string, unknown>
    if (typeof event !== 'string' || typeof sessionId !== 'string' || typeof seq !== 'number') {
      return undefined
    }
    return {
      deliveryId,
      event,
      sessionId,
      seq,
      data,
      envelope: envelope as Record<string, unknown>
    }
  }
}
