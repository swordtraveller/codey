import type { Worker } from 'node:worker_threads'
import { Worker as NodeWorker } from 'node:worker_threads'
import { join } from 'node:path'
import type { ContextWorkerInput, ContextWorkerOutput, ContextWorkerResponse } from './context-worker-protocol'

const abortError = (): Error => Object.assign(new Error('Stopped by user'), { name: 'AbortError' })
type Pending = {
  resolve: (value: ContextWorkerOutput) => void
  reject: (error: Error) => void
  cleanup: () => void
}

/** One worker per active run: cache persists between requests, cancellation ends CPU work. */
export class ContextWorkerClient {
  private worker?: Worker
  private pending = new Map<number, Pending>()
  private nextId = 0
  private closed = false

  constructor(private readonly factory: () => Worker = () => new NodeWorker(join(__dirname, 'context-worker.js'), {
    workerData: { resourcesPath: process.resourcesPath },
  })) {}

  run(input: ContextWorkerInput, signal?: AbortSignal): Promise<ContextWorkerOutput> {
    if (signal?.aborted) return Promise.reject(abortError())
    if (this.closed) return Promise.reject(new Error('Context worker is closed'))
    return new Promise((resolve, reject) => {
      try {
        if (!this.worker) {
          const worker = this.factory()
          this.worker = worker
          worker.on('message', (response: ContextWorkerResponse) => {
            if (this.closed || worker !== this.worker) return
            const task = this.pending.get(response.id)
            if (!task) return
            this.pending.delete(response.id)
            task.cleanup()
            if (response.ok) task.resolve(response.output)
            else task.reject(new Error(response.error))
          })
          worker.on('error', (error) => {
            if (worker === this.worker) this.dispose(error instanceof Error ? error : new Error(String(error)))
          })
          worker.on('exit', (code) => {
            if (worker === this.worker) this.dispose(new Error('Context worker exited unexpectedly (' + code + ')'))
          })
        }
        const id = ++this.nextId
        const onAbort = (): void => this.dispose(abortError())
        this.pending.set(id, { resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) })
        signal?.addEventListener('abort', onAbort, { once: true })
        // Check again after registering the listener before transferring any data.
        if (signal?.aborted) {
          onAbort()
          return
        }
        this.worker.postMessage({ id, input })
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error))
        this.dispose(failure)
        reject(failure)
      }
    })
  }

  dispose(error = new Error('Context worker is closed')): void {
    if (this.closed) return
    this.closed = true
    const worker = this.worker
    this.worker = undefined
    for (const task of this.pending.values()) {
      task.cleanup()
      task.reject(error)
    }
    this.pending.clear()
    if (worker) void worker.terminate().catch(() => undefined)
  }
}
