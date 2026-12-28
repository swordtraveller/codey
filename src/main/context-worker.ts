import { parentPort, workerData } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'
import { estimatedImageTokens } from '../shared/image-attachments'
import { countContextTokens, sumContextMessageTokens } from './context-utils'
import { manageContext } from './context'
import { buildContextDebugSnapshot } from './context-snapshot'
import { collectContextDiagnostics } from './context-diagnostics'
import type { ContextWorkerRequest, ContextWorkerResponse, ContextWorkerTiming } from './context-worker-protocol'

// Node workers do not expose Electron's resourcesPath. Preserve native strategy
// runner lookup in packaged builds without importing Electron in the worker.
if (workerData?.resourcesPath) Object.defineProperty(process, 'resourcesPath', { value: workerData.resourcesPath })
parentPort!.on('message', ({ id, input }: ContextWorkerRequest) => {
  try {
    const timings: ContextWorkerTiming[] = []
    const measure = <T>(phase: string, operation: () => T): T => {
      const startedAt = performance.now()
      let diagnostics: ContextWorkerTiming['diagnostics']
      const result = input.diagnostics
        ? collectContextDiagnostics(operation, (metrics) => { diagnostics = metrics })
        : operation()
      timings.push({ phase, durationMs: performance.now() - startedAt, diagnostics })
      return result
    }
    const managed = measure('context-diagnostics', () => manageContext(input.messages, input.tools,
      input.modelConfig, input.contextConfig, input.runtime))
    const snapshot = input.snapshot && measure('context-snapshot-build', () => buildContextDebugSnapshot(
      managed, input.contextConfig, input.snapshot!.requestId, input.snapshot!.roundId, input.snapshot!.roundCount))
    // Estimate components independently, without changing budgeting or provider usage.
    const observationTokens = input.observationControls === undefined ? undefined : {
      controls: input.observationControls ? countContextTokens(input.observationControls) : 0,
      history: sumContextMessageTokens(managed.messages.filter(message =>
        message.role !== 'system' && message.id !== input.runtime?.latestUserMessageId)),
      imageBudget: estimatedImageTokens,
      totalInput: managed.metrics.compressedTokens,
    }
    const response: ContextWorkerResponse = { id, ok: true, output: { managed, snapshot, timings, observationTokens } }
    parentPort!.postMessage(response)
  } catch (error) {
    const response: ContextWorkerResponse = { id, ok: false, error: error instanceof Error ? error.message : String(error) }
    parentPort!.postMessage(response)
  }
})
