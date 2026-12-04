import { Logger as NestLogger } from '@nestjs/common'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Logger } from 'nestjs-pino'

import { mergeQueueSources, setupBullBoard } from './api/bull-board.js'
import { setupDocs } from './api/openapi.js'
import { APP_CONFIG } from './config/config.module.js'
import type { AppConfig } from './config/env.schema.js'
import { applyServerTimeouts, setupHttp } from './infra/http/http-setup.js'
import { STOP_SIGNALS, armHardExit } from './infra/process/hard-exit.js'
import { GatewayIoAdapter } from './realtime/socket-io.adapter.js'
import { DeliveryQueueService } from './services/delivery-queue.service.js'
import { HeldEventQueueService } from './services/held-event-queue.service.js'
import { HeldEventProcessor } from './services/held-event.processor.js'
import { ReadinessService } from './services/readiness.service.js'
import { SendQueueService } from './services/send-queue.service.js'
import { WebhookDispatcherService } from './services/webhook-dispatcher.service.js'
import { EventPipelineService } from './whatsapp/event-pipeline.service.js'

// The graceful shutdown. `/ready` turns 503 first. Then everything that still publishes runs while
// the consumers of the event bus (webhooks, sockets) listen, because Nest stops them in
// `onModuleDestroy`: what the order buffers hold, the sends in flight, and the deliveries the
// dispatcher is storing. Then `app.close()` runs the hooks (sessions destroyed without logout,
// Postgres and Redis closed). process.exit after the hooks instead of re-sending the signal to
// itself: the re-sent signal left the process alive until the hard exit when Redis was down
// (measured: 30 s).
function shutDownOnSignal(app: NestFastifyApplication): void {
  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    void (async () => {
      try {
        app.get(ReadinessService).beginShutdown()
        await app.get(EventPipelineService).flushAll()
        await app.get(SendQueueService).drain()
        await Promise.all([
          app.get(WebhookDispatcherService).drain(),
          app.get(HeldEventProcessor).stop()
        ])
        await app.close()
        process.exit(0)
      } catch (error: unknown) {
        const kind = error instanceof Error ? error.name : typeof error
        new NestLogger('Shutdown').fatal(`The shutdown failed (${kind})`)
        process.exit(1)
      }
    })()
  }
  for (const signal of STOP_SIGNALS) process.on(signal, stop)
}

// Everything the process does to an application it has created, up to listening: the logger, the
// shutdown on a signal and the hard exit, the HTTP setup and the WebSocket adapter. `main.ts` calls
// it with the real application; the resilience suites call it with the same application built on a
// fake WhatsApp client, so a signal or a crash reaches the code that ships.
export async function serve(app: NestFastifyApplication): Promise<void> {
  app.useLogger(app.get(Logger))
  // Before the signal handler below: the clock starts at the first stop signal
  armHardExit()
  shutDownOnSignal(app)
  const config = app.get<AppConfig>(APP_CONFIG)
  app.useWebSocketAdapter(new GatewayIoAdapter(app, config))
  await setupHttp(app, config)
  applyServerTimeouts(app.getHttpServer(), config)
  setupDocs(app, config)
  await setupBullBoard(
    app,
    config,
    mergeQueueSources(
      app.get(SendQueueService),
      app.get(DeliveryQueueService),
      app.get(HeldEventQueueService)
    )
  )
  await app.listen(config.PORT, config.HOST)
}
