import { type ChildProcess, execFileSync, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { env as shellEnv } from 'node:process'

import { ADMIN, PEER, gatewayEnv, type ChaosEnv } from './chaos-app.js'
import { eventually } from './chaos.js'

// What the parent asks of the gateway process, and what it hears back
interface EmitCommand {
  cmd: 'emit'
  sessionId: string
  event: unknown
}
interface UnemittedCommand {
  cmd: 'unemitted'
  sessionId: string
}
// What WhatsApp holds for one chat, for the reconciliation of the next `ready`
interface HistoryCommand {
  cmd: 'history'
  sessionId: string
  chatId: string
  messages: unknown[]
}
interface HoldSendsCommand {
  cmd: 'hold-sends'
  sessionId: string
}
interface ReleaseSendsCommand {
  cmd: 'release-sends'
}
// How many times the client of the session was asked to send in this process
interface SendCountCommand {
  cmd: 'send-count'
  sessionId: string
}
export type CommandBody =
  | EmitCommand
  | UnemittedCommand
  | HistoryCommand
  | HoldSendsCommand
  | ReleaseSendsCommand
  | SendCountCommand
export type ChildCommand = CommandBody & { id: number }

export type ChildMessage =
  | { type: 'listening' }
  | { type: 'send-started' }
  | { type: 'event'; envelope: unknown }
  | { type: 'reply'; id: number; value: unknown }

export interface PublishedEvent {
  event: string
  seq: number
  sessionId: string
  data: { id?: string; [key: string]: unknown }
}

export interface Exit {
  code: number | null
  signal: NodeJS.Signals | null
  // How long the process took from the signal to its exit, when a signal was sent
  tookMs: number | undefined
}

// A boot on a busy runner takes tens of seconds; nothing else the process reports is slower
const SEEN_TIMEOUT_MS = 90_000
const LOG_TAIL = 8_000

const ENTRY = 'node_modules/.cache/chaos-gateway/tests/helpers/chaos-gateway-process.js'

let compiled = false

// Once per spec file (incremental, so the next ones cost little)
function compileGateway(): void {
  if (compiled) return
  execFileSync('node_modules/.bin/tsc', ['-p', 'tsconfig.chaos.json'], { stdio: 'pipe' })
  compiled = true
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address === null || typeof address === 'string') reject(new Error('no port'))
        else resolve(address.port)
      })
    })
  })
}

// The gateway in a process of its own, on the fake client, against the given Postgres and Redis. A
// spec can SIGKILL it (a crash: nothing flushes) or send it SIGTERM (the graceful shutdown of the
// supervisor) and read what it did: the events it published, its exit code and what it logged.
export class GatewayProcess {
  readonly events: PublishedEvent[] = []
  readonly exited: Promise<Exit>
  private output = ''
  private nextId = 1
  private signalledAt: number | undefined
  private readonly replies = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private readonly waiting = new Map<string, (() => void)[]>()
  private readonly seen = new Set<string>()

  private constructor(
    private readonly child: ChildProcess,
    readonly port: number
  ) {
    child.stdout?.on('data', (chunk: Buffer) => (this.output += chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => (this.output += chunk.toString()))
    child.on('message', (message: ChildMessage) => this.onMessage(message))
    // A send on a closed channel emits `error`: with no listener it would be an uncaught exception
    child.on('error', () => undefined)
    child.once('exit', () => {
      for (const { reject } of this.replies.values())
        reject(new Error('the gateway process exited'))
      this.replies.clear()
    })
    this.exited = new Promise(resolve => {
      child.once('exit', (code, signal) =>
        resolve({
          code,
          signal,
          tookMs: this.signalledAt === undefined ? undefined : Date.now() - this.signalledAt
        })
      )
    })
  }

  // The process is forked and not waited for: a suite that starts it against a dependency that is
  // down needs it before it listens
  static async spawn(
    urls: ChaosEnv,
    extraEnv: Record<string, string> = {}
  ): Promise<GatewayProcess> {
    compileGateway()
    const port = await freePort()
    const child = fork(ENTRY, [], {
      // Not the flags of the Jest worker that forks it
      execArgv: [],
      silent: true,
      env: {
        ...shellEnv,
        ...gatewayEnv(urls, extraEnv),
        HOST: '127.0.0.1',
        PORT: String(port),
        LOG_LEVEL: 'info'
      }
    })
    return new GatewayProcess(child, port)
  }

  // Resolves once the process listens; rejects with what it wrote when it exits first
  static async start(
    urls: ChaosEnv,
    extraEnv: Record<string, string> = {}
  ): Promise<GatewayProcess> {
    const gateway = await GatewayProcess.spawn(urls, extraEnv)
    try {
      await gateway.untilListening()
    } catch (error) {
      await gateway.dispose()
      throw error
    }
    return gateway
  }

  logs(): string {
    return this.output
  }

  // For a suite that must act while the process is waiting for a dependency
  async untilLogged(text: string): Promise<void> {
    await eventually(() => this.output.includes(text), { what: `the log to say "${text}"` })
  }

  private onMessage(message: ChildMessage): void {
    if (message.type === 'event') {
      this.events.push(message.envelope as PublishedEvent)
    } else if (message.type === 'reply') {
      this.replies.get(message.id)?.resolve(message.value)
      this.replies.delete(message.id)
    } else {
      this.seen.add(message.type)
      for (const resolve of this.waiting.get(message.type) ?? []) resolve()
      this.waiting.delete(message.type)
    }
  }

  untilListening(): Promise<void> {
    return this.untilSeen('listening')
  }

  // Rejects, with what the process wrote, when it exits before the message arrives or the message
  // does not arrive in time: a wait with no end only says that the test ran out of time
  async untilSeen(type: 'listening' | 'send-started'): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `no "${type}" from the gateway process in ${SEEN_TIMEOUT_MS} ms:\n${this.output.slice(-LOG_TAIL)}`
          )
        )
      }, SEEN_TIMEOUT_MS)
    })
    try {
      await Promise.race([
        this.received(type),
        late,
        this.exited.then(exit => {
          throw new Error(
            `the gateway process exited (${String(exit.code ?? exit.signal)}) before "${type}":\n${this.output}`
          )
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private received(type: string): Promise<void> {
    if (this.seen.has(type)) return Promise.resolve()
    return new Promise(resolve => {
      this.waiting.set(type, [...(this.waiting.get(type) ?? []), resolve])
    })
  }

  command(body: CommandBody): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.replies.set(id, { resolve, reject })
      this.child.send({ ...body, id })
    })
  }

  async request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
    headers: Record<string, string> = ADMIN
  ): Promise<{ status: number; body: unknown }> {
    const response = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method,
      headers: {
        ...headers,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' })
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
    })
    const text = await response.text()
    return {
      status: response.status,
      body: text === '' ? undefined : (JSON.parse(text) as unknown)
    }
  }

  // A session that is `ready`, with the humanizing off so a reply is not delayed
  async openSession(): Promise<string> {
    const sessionId = `chaos-${randomUUID().slice(0, 8)}`
    const created = await this.request('POST', '/v1/sessions', { id: sessionId })
    if (created.status !== 201) throw new Error(`create session answered ${created.status}`)
    const started = await this.request('POST', `/v1/sessions/${sessionId}/start`)
    if (started.status !== 200) throw new Error(`start session answered ${started.status}`)
    // `start` answers before the client listens, and a `ready` emitted earlier is lost: the session
    // would never be ready and its sends would wait for it
    await this.emitWhenPresent(sessionId, { event: 'ready', data: {} })
    await this.untilReady(sessionId)
    await this.request('PATCH', `/v1/sessions/${sessionId}`, {
      settings: { humanize: { enabled: false } }
    })
    return sessionId
  }

  // The session manager applies a `ready` after reading the account and writing the row; a send that
  // gets there first is refused with SESSION_NOT_READY
  async untilReady(sessionId: string): Promise<void> {
    let status: unknown
    await eventually(
      async () => {
        const answer = await this.request('GET', `/v1/sessions/${sessionId}`)
        status = (answer.body as { status?: unknown } | undefined)?.status
        return status === 'ready'
      },
      { what: `${sessionId} to be ready` }
    ).catch((error: unknown) => {
      throw new Error(`${sessionId} stayed ${String(status)}`, { cause: error })
    })
  }

  send(
    sessionId: string,
    body: string,
    idempotencyKey?: string
  ): Promise<{ status: number; body: unknown }> {
    return this.request(
      'POST',
      `/v1/sessions/${sessionId}/messages`,
      { to: PEER, type: 'text', body },
      idempotencyKey === undefined ? ADMIN : { ...ADMIN, 'idempotency-key': idempotencyKey }
    )
  }

  // The restore of the sessions after a boot builds the client some time after the process listens
  async emitWhenPresent(sessionId: string, event: unknown): Promise<void> {
    await eventually(async () => (await this.command({ cmd: 'emit', sessionId, event })) === true, {
      what: `the client of ${sessionId} to exist`,
      timeoutMs: 60_000
    })
  }

  async historyWhenPresent(sessionId: string, chatId: string, messages: unknown[]): Promise<void> {
    await eventually(
      async () => (await this.command({ cmd: 'history', sessionId, chatId, messages })) === true,
      { what: `the client of ${sessionId} to exist`, timeoutMs: 60_000 }
    )
  }

  // The ids of the messages of the session stored and not yet published
  async unemitted(sessionId: string): Promise<string[]> {
    return (await this.command({ cmd: 'unemitted', sessionId })) as string[]
  }

  async untilUnemitted(sessionId: string, count: number): Promise<void> {
    await eventually(async () => (await this.unemitted(sessionId)).length === count, {
      what: `${count} stored messages waiting to be published`
    })
  }

  messageIds(sessionId: string): string[] {
    return this.events
      .filter(event => event.sessionId === sessionId && event.event === 'message')
      .map(event => String(event.data.id))
  }

  async untilPublished(count: number, sessionId: string): Promise<void> {
    await eventually(() => this.messageIds(sessionId).length >= count, {
      what: `${count} messages to be published`
    })
  }

  hasExited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null
  }

  // A crash: the process gets no chance to flush anything
  async kill(): Promise<Exit> {
    this.signalledAt = Date.now()
    this.child.kill('SIGKILL')
    return this.exited
  }

  // What a supervisor does to stop a container
  async terminate(): Promise<Exit> {
    this.signalledAt = Date.now()
    this.child.kill('SIGTERM')
    return this.exited
  }

  // For a teardown: gone, whatever it was doing
  async dispose(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
    await this.exited
  }
}
