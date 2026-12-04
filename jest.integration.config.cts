const base = require('./jest.config.cts')

// Same transform and module mapping as the unit config; only what differs is restated
module.exports = {
  ...base,
  // Runs the Postgres/Redis suites that the unit config skips
  testPathIgnorePatterns: ['/node_modules/', '\\.e2e-real\\.spec\\.ts$'],
  testMatch: [
    '<rootDir>/src/**/*.integration.spec.ts',
    '<rootDir>/tests/**/*.integration.spec.ts',
    // The unit specs of the files that carry a threshold below
    '<rootDir>/src/services/send-queue*.spec.ts',
    '<rootDir>/src/whatsapp/event-pipeline*.spec.ts',
    '<rootDir>/src/whatsapp/inbound-order-buffer*.spec.ts'
  ],
  maxWorkers: 1,
  // Only the files that carry a threshold are measured here (CI runs this config with `--coverage`):
  // the thresholds below are evaluated per file, and nothing else is counted against them
  collectCoverageFrom: [
    'src/services/send-queue*.ts',
    'src/whatsapp/event-pipeline*.ts',
    'src/whatsapp/inbound-order-buffer*.ts',
    '!**/*.spec.ts',
    '!**/*.d.ts'
  ],
  // Critical code is held to a higher bar than the global one of the unit config. The unit specs of these
  // files run here too (they are the bulk of the measure: the integration suites alone leave the pure
  // logic uncovered), and the integration job of CI runs this config with `--coverage`.
  coverageThreshold: {
    './src/services/send-queue.*.ts': {
      lines: 90,
      functions: 90,
      statements: 90,
      branches: 90
    },
    './src/whatsapp/event-pipeline.!(service).ts': {
      lines: 90,
      functions: 90,
      statements: 90,
      branches: 90
    },
    './src/whatsapp/inbound-order-buffer*': {
      lines: 90,
      functions: 90,
      statements: 90,
      branches: 90
    },
    // 35 of its 40 branches is all that can run: the other 5 are the guards the compiler emits for the
    // decorator metadata of the constructor, whose false side cannot happen. Every branch of the code
    // is covered, so the floor is that number. The glob above leaves the file out (`!(service)`): a
    // threshold of a path and one of a glob both apply to a file that matches them.
    './src/whatsapp/event-pipeline.service.ts': {
      lines: 90,
      functions: 90,
      statements: 90,
      branches: 87
    }
  }
}
