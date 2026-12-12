import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

// Run the actual worker source without depending on a previous application build.
export function createSourceContextWorker(): Worker {
  return new Worker(`require(${JSON.stringify(require.resolve('tsx/cjs'))}); require(${JSON.stringify(require.resolve('../../src/main/context-worker.ts'))})`, { eval: true })
}

