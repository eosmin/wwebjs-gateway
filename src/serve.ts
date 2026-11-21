import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Logger } from 'nestjs-pino'

import { mergeQueueSources, setupBullBoard } from './api/bull-board.js'
import { setupDocs } from './api/openapi.js'
import { APP_CONFIG } from './config/config.module.js'
import type { AppConfig } from './config/env.schema.js'
import { applyServerTimeouts, setupHttp } from './infra/http/http-setup.js'
import { armHardExit } from './infra/process/hard-exit.js'
import { GatewayIoAdapter } from './realtime/socket-io.adapter.js'
import { DeliveryQueueService } from './services/delivery-queue.service.js'
import { SendQueueService } from './services/send-queue.service.js'

// Everything the process does to an application it has created, up to listening: the logger, the
// shutdown hooks and the hard exit, the HTTP setup and the WebSocket adapter. `main.ts` calls it
// with the real application; the resilience suites call it with the same application built on a
// fake WhatsApp client, so a signal or a crash reaches the code that ships.
export async function serve(app: NestFastifyApplication): Promise<void> {
  app.useLogger(app.get(Logger))
  // process.exit after the hooks instead of re-sending the signal to itself: the re-sent signal
  // left the process alive until the hard exit when Redis was down (measured: 30 s)
  app.enableShutdownHooks(undefined, { useProcessExit: true })
  armHardExit()
  const config = app.get<AppConfig>(APP_CONFIG)
  app.useWebSocketAdapter(new GatewayIoAdapter(app, config))
  await setupHttp(app, config)
  applyServerTimeouts(app.getHttpServer(), config)
  setupDocs(app, config)
  await setupBullBoard(
    app,
    config,
    mergeQueueSources(app.get(SendQueueService), app.get(DeliveryQueueService))
  )
  await app.listen(config.PORT, config.HOST)
}
