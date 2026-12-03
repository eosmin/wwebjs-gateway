import { NestFactory } from '@nestjs/core'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'

import { AppModule } from './app.module.js'
import { createFastifyAdapter } from './infra/logger/fastify-adapter.js'
import { formatStartupFailure } from './infra/process/startup-failure.js'
import { serve } from './serve.js'

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, createFastifyAdapter(), {
    bufferLogs: true,
    // The error reaches the catch below instead of aborting the process without a message
    abortOnError: false
  })
  await serve(app)
}

// A failure while the application starts (Redis or Postgres unreachable, an invalid environment)
// must end the process with the reason on stderr and a non-zero code, not leave it half started
bootstrap().catch((error: unknown) => {
  process.stderr.write(formatStartupFailure(error))
  process.exit(1)
})
