import { performance } from 'node:perf_hooks'

export type ContextDiagnostics = {
  tokenizationCalls: number
  tokenizationMs: number
  tokenizedCharacters: number
  messageCacheHits: number
  messageCacheMisses: number
  stages: Record<string, number>
}

let active: ContextDiagnostics | undefined

/** Synchronous scope only: always restore the previous collector, including on failure. */
export function collectContextDiagnostics<T>(operation: () => T, report: (metrics: ContextDiagnostics) => void): T {
  const previous = active
  const metrics: ContextDiagnostics = {
    tokenizationCalls: 0, tokenizationMs: 0, tokenizedCharacters: 0,
    messageCacheHits: 0, messageCacheMisses: 0, stages: {},
  }
  active = metrics
  try {
    return operation()
  } finally {
    active = previous
    report(metrics)
  }
}

export function currentContextDiagnostics(): ContextDiagnostics | undefined {
  return active
}

/** Each mark closes the interval since the preceding mark; stages are inclusive of tokenization. */
export function createContextStageTimer(): (phase: string) => void {
  const metrics = active
  if (!metrics) return () => undefined
  let startedAt = performance.now()
  return (phase) => {
    const now = performance.now()
    metrics.stages[phase] = (metrics.stages[phase] ?? 0) + now - startedAt
    startedAt = now
  }
}
