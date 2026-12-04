import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Logger } from 'nestjs-pino'

import { mergeQueueSources, setupBullBoard } from './api/bull-board.js'
import { setupDocs } from './api/openapi.js'
import { APP_CONFIG } from './config/config.module.js'
import type { AppConfig } from './config/env.schema.js'
import { applyServerTimeouts, refuseWhileStopping, setupHttp } from './infra/http/http-setup.js'
import { STOP_SIGNALS, armHardExit } from './infra/process/hard-exit.js'
import { SHUTDOWN_PHASE_MS, runPhases } from './infra/process/shutdown.js'
import { OperationDispatcherService } from './realtime/operation-dispatcher.service.js'
import { GatewayIoAdapter } from './realtime/socket-io.adapter.js'
import { DeliveryQueueService } from './services/delivery-queue.service.js'
import { DeliveryProcessor } from './services/delivery.processor.js'
import { HeldEventQueueService } from './services/held-event-queue.service.js'
import { HeldEventProcessor } from './services/held-event.processor.js'
import { ReadinessService } from './services/readiness.service.js'
import { RetentionService } from './services/retention.service.js'
import { SendQueueService } from './services/send-queue.service.js'
import { WebhookDispatcherService } from './services/webhook-dispatcher.service.js'
import { EventPipelineService } from './whatsapp/event-pipeline.service.js'

// The graceful shutdown. `/ready` turns 503 first and no new request or socket command is taken.
// Then everything that still publishes runs while the consumers of the event bus (webhooks, sockets)
// listen, because Nest stops them in `onModuleDestroy`: what the order buffers hold, the sends in
// flight, and the deliveries the dispatcher is storing. Then `app.close()` runs the hooks (sessions
// destroyed without logout, Postgres and Redis closed). Each phase has a cap (SHUTDOWN_PHASE_MS).
// process.exit after the hooks instead of re-sending the signal to itself: the re-sent signal left
// the process alive until the hard exit when Redis was down (measured: 30 s).
function shutDownOnSignal(app: NestFastifyApplication): void {
  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    app.get(ReadinessService).beginShutdown()
    app.get(OperationDispatcherService).refuseCommands()
    void runPhases([
      {
        name: 'work',
        budgetMs: SHUTDOWN_PHASE_MS.work,
        run: () =>
          Promise.all([app.get(EventPipelineService).flushAll(), app.get(SendQueueService).drain()])
      },
      {
        name: 'consumers',
        budgetMs: SHUTDOWN_PHASE_MS.consumers,
        run: () =>
          Promise.all([
            app.get(WebhookDispatcherService).drain(),
            app.get(HeldEventProcessor).stop(),
            app.get(DeliveryProcessor).stop(),
            app.get(RetentionService).stopWorker()
          ])
      },
      { name: 'close', budgetMs: SHUTDOWN_PHASE_MS.close, run: () => app.close() }
    ]).then(clean => process.exit(clean ? 0 : 1))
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
  // After setupHttp, so the refusal carries the security and CORS headers
  const readiness = app.get(ReadinessService)
  refuseWhileStopping(app.getHttpAdapter().getInstance(), () => readiness.shuttingDown)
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
