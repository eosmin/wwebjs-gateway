import { releaseAtNextSpecFile } from './spec-leftovers.js'

// `setupFilesAfterEnv` of both suites: what a spec file leaves on the lists of Node ends when the
// next one of its worker starts
releaseAtNextSpecFile()
