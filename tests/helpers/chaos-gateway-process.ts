// The gateway as its own process, for the resilience suites that need a real signal or a real crash:
// the same application and the same `serve` as `main.ts`, with the fake client in place of Chromium.
// The parent (`chaos-process.ts`) drives it over IPC. Compiled with `tsc` before it is forked
// (`tsconfig.chaos.json`); the environment is the parent's.
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'

import type { ChildCommand, ChildMessage } from './chaos-process.js'
import { buildMessageDto, FakeWhatsAppClientFactory } from './fake-whatsapp-client.js'

const sendToParent = (message: ChildMessage): void => {
  process.send?.(message)
}

async function main(): Promise<void> {
  const { AppModule } = await import('../../src/app.module.js')
  const { createFastifyAdapter } = await import('../../src/infra/logger/fastify-adapter.js')
  const { formatStartupFailure } = await import('../../src/infra/process/startup-failure.js')
  const { serve } = await import('../../src/serve.js')
  const { WHATSAPP_CLIENT_FACTORY } = await import('../../src/whatsapp/whatsapp-client.port.js')
  const { EventBusService } = await import('../../src/whatsapp/event-bus.service.js')
  const { MessagesRepository } =
    await import('../../src/database/repositories/messages.repository.js')

  const factory = new FakeWhatsAppClientFactory()
  let releaseSend: (() => void) | undefined

  try {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WHATSAPP_CLIENT_FACTORY)
      .useValue(factory.create)
      .compile()
    const app = moduleRef.createNestApplication<NestFastifyApplication>(createFastifyAdapter(), {
      bufferLogs: true
    })
    await serve(app)

    app.get(EventBusService).subscribe('*', envelope => {
      sendToParent({ type: 'event', envelope: JSON.parse(JSON.stringify(envelope)) as unknown })
    })
    const messages = app.get(MessagesRepository)

    process.on('message', (command: ChildCommand) => {
      void (async () => {
        let value: unknown
        if (command.cmd === 'emit') {
          // false while no client of the session listens yet: the session manager builds the client,
          // opens the pipeline, subscribes and only then calls `initialize`. An event emitted before
          // that is lost.
          const client = factory.clientFor(command.sessionId)
          value = client !== undefined && client.callsOf('initialize').length > 0
          if (value === true) client?.emit(command.event as never)
        } else if (command.cmd === 'history') {
          const client = factory.clientFor(command.sessionId)
          value = client !== undefined && client.callsOf('initialize').length > 0
          client?.script('getChats', () => [
            {
              id: command.chatId,
              archived: false,
              isGroup: false,
              isReadOnly: false,
              isMuted: false,
              muteExpiration: 0,
              name: command.chatId,
              timestamp: Math.floor(Date.now() / 1000),
              unreadCount: command.messages.length,
              pinned: false,
              isLocked: false
            }
          ])
          client?.script('fetchMessages', () => command.messages as never)
        } else if (command.cmd === 'unemitted') {
          const held = await messages.listUnemitted({ sessionId: command.sessionId, limit: 1000 })
          value = held.map(row => row.id)
        } else if (command.cmd === 'hold-sends') {
          const client = factory.clientFor(command.sessionId)
          client?.script('sendMessage', (chatId, content) => {
            sendToParent({ type: 'send-started' })
            return new Promise(resolve => {
              releaseSend = () =>
                resolve(
                  buildMessageDto({
                    chatId,
                    fromMe: true,
                    body: typeof content === 'string' ? content : '',
                    sentAt: new Date().toISOString(),
                    receivedAt: new Date().toISOString()
                  })
                )
            })
          })
        } else if (command.cmd === 'send-count') {
          value = factory.clientFor(command.sessionId)?.callsOf('sendMessage').length
        } else if (command.cmd === 'release-sends') {
          releaseSend?.()
        }
        sendToParent({ type: 'reply', id: command.id, value })
      })()
    })
    sendToParent({ type: 'listening' })
  } catch (error) {
    process.stderr.write(formatStartupFailure(error))
    process.exit(1)
  }
}

void main()
