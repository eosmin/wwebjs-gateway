const { availableParallelism } = require('node:os')

module.exports = {
  // The default of Jest (one less than the cores) up to six. The workers all die together and Jest
  // gives each 500 ms: with 11 of them the system alone took most of that, and a slow one fails the
  // run (`scripts/jest-strict.ts`). A run with six takes no longer than one with eleven (about 11 s
  // each on that laptop). What a worker holds when it dies is bounded by the Node flags of
  // `scripts/lib/jest-command.ts`. Watch mode keeps half the cores (package.json)
  maxWorkers: Math.min(6, Math.max(1, availableParallelism() - 1)),
  testEnvironment: 'node',
  // `process.hrtime` stays real under `jest.useFakeTimers()`. The Node metrics of a MetricsService keep
  // intervals that run until the next spec file starts and measure with it: a faked value in between
  // makes the next tick record one sample for every 100 ms of uptime of the machine, and the worker
  // spins until it is force exited. A spec that passes its own `doNotFake` repeats 'hrtime' (this list is replaced).
  fakeTimers: { doNotFake: ['hrtime'] },
  setupFiles: ['<rootDir>/tests/helpers/env.ts'],
  // Frees the vm context of each finished spec file (the integration suites inherit it): a worker
  // that keeps them is too big to be gone in the 500 ms Jest gives it, and the run fails
  // (`scripts/jest-strict.ts`)
  setupFilesAfterEnv: ['<rootDir>/tests/helpers/release-spec-leftovers.ts'],
  transform: { '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }] },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  // Sources import siblings with the ESM `.js` suffix; Jest resolves the `.ts` file behind it
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  // Globs instead of `roots`: a directory that does not exist yet (tests/) is simply empty, so a spec
  // placed there later is found without touching this file
  testMatch: [
    '<rootDir>/src/**/*.spec.ts',
    '<rootDir>/tests/**/*.spec.ts',
    '<rootDir>/scripts/**/*.spec.ts'
  ],
  // Needs Postgres/Redis (integration job) or a real WhatsApp account (opt-in)
  testPathIgnorePatterns: [
    '/node_modules/',
    '\\.integration\\.spec\\.ts$',
    '\\.e2e-real\\.spec\\.ts$'
  ],
  coverageDirectory: 'coverage',
  // Count every source file, not only the ones a test happens to load: a file nobody tests must
  // lower the number, or a threshold means nothing
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    'scripts/lib/**/*.ts',
    '!**/*.spec.{ts,tsx}',
    '!**/*.d.ts',
    '!**/index.ts',
    '!src/generated/**',
    '!src/main.ts', // bootstrap: exercised by the boot smoke test in CI
    '!src/serve.ts', // the setup main.ts runs on the application: exercised by the boot smoke test and the resilience suites
    '!src/database/repositories/**', // plain Prisma queries: covered by tests/integration against Postgres
    '!src/database/database.module.ts', // wiring only: loaded by the same integration suites
    '!src/whatsapp/wwebjs-adapter.ts' // its wiring is tested by wwebjs-adapter.spec.ts; the calls into WhatsApp Web need a real account (opt-in E2E_REAL suite)
  ],
  coverageThreshold: { global: { lines: 80, functions: 80, statements: 80, branches: 75 } }
}
