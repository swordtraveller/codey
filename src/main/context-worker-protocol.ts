import type { ObservationTokens } from '../shared/observation'
import type { ContextManagementConfig, ContextDebugSnapshot, ModelConfig } from '../shared/types'
import type { ContextManagementRuntime, ContextMessage, ContextResult } from './context'
import type { ContextDiagnostics } from './context-diagnostics'

export type ContextWorkerInput = {
  messages: ContextMessage[]
  tools: object[]
  modelConfig: ModelConfig
  contextConfig: ContextManagementConfig
  runtime?: ContextManagementRuntime
  snapshot?: { requestId: string; roundId: string; roundCount: number }
  observationControls?: string
  diagnostics?: boolean
}
export type ContextWorkerTiming = { phase: string; durationMs: number; diagnostics?: ContextDiagnostics }
export type ContextWorkerOutput = {
  managed: ContextResult
  snapshot?: ContextDebugSnapshot
  timings: ContextWorkerTiming[]
  observationTokens?: ObservationTokens
}
export type ContextWorkerRequest = { id: number; input: ContextWorkerInput }
export type ContextWorkerResponse = { id: number } & ({ ok: true; output: ContextWorkerOutput } | { ok: false; error: string })
