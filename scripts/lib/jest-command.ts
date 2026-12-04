// How `scripts/jest-strict.ts` starts Jest. Jest gives a worker 500 ms to be gone at the end of a
// run, and a worker that had run thirty spec files needed about 250 ms of them on an idle laptop:
// with `--experimental-vm-modules` (pnpm-workspace.yaml) it still held the vm context of every file.
// The two flags only work together. The compilation cache of V8 is what keeps those contexts alive,
// and without it V8 can free them, but it waits until the heap has grown several times over.
export const JEST_NODE_FLAGS: readonly string[] = [
  '--no-compilation-cache',
  // The next full collection comes when the heap is 1.2 times what the last one left. Unlike a limit
  // on the size of the heap, it cannot make a run out of memory
  '--heap-growing-percent=20'
]

// Relative to the repository root, where pnpm runs its scripts. Node runs the binary itself, not the
// shim of pnpm, so there is no NODE_PATH fallback to the hoisted packages: a package that is not
// declared resolves under `pnpm exec jest` and fails here and in CI
const JEST_BIN = 'node_modules/jest/bin/jest.js'

// Jest copies the Node flags of its own process to its workers
export function jestNodeArgs(jestArgs: readonly string[]): string[] {
  return [...JEST_NODE_FLAGS, JEST_BIN, ...jestArgs]
}
