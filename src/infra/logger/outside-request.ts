import { AsyncLocalStorage } from 'node:async_hooks'

// Runs a function with no request around it. `nestjs-pino` keeps the logger of a request in an
// `AsyncLocalStorage`, and whatever is created while one is served (a browser, a worker, their
// timers and listeners) keeps it for as long as it lives, so every line they write later carried
// the `req` of the request that happened to start them. The context captured here, when the module
// loads, is the empty one; the storage of the library itself is not exported.
export const outsideRequest = AsyncLocalStorage.snapshot()
