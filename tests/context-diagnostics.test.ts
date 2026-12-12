import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectContextDiagnostics, currentContextDiagnostics, type ContextDiagnostics } from '../src/main/context-diagnostics'
import { countContextMessageTokens, countContextTokens } from '../src/main/context-utils'
import { manageContext, type ContextMessage } from '../src/main/context'
import { defaultContextManagementConfig, defaultModelConfig } from '../src/shared/types'

function capture<T>(operation: () => T): { result: T; metrics: ContextDiagnostics } {
  let metrics!: ContextDiagnostics
  const result = collectContextDiagnostics(operation, (value) => { metrics = value })
  return { result, metrics }
}

describe('context diagnostics', () => {
  afterEach(() => vi.useRealTimers())
  it('counts cache hits, misses, mutations and raw tokenization without retaining content', () => {
    const message: ContextMessage = { id: 'diagnostics-cache', role: 'user', content: 'private message' }
    const { metrics } = capture(() => {
      countContextMessageTokens(message)
      countContextMessageTokens({ ...message })
      countContextMessageTokens({ ...message, content: 'changed message' })
      const anonymous: ContextMessage = { role: 'assistant', content: 'anonymous' }
      countContextMessageTokens(anonymous)
      countContextMessageTokens(anonymous)
      countContextTokens([])
    })
    expect(metrics.messageCacheHits).toBe(2)
    expect(metrics.messageCacheMisses).toBe(3)
    expect(metrics.tokenizationCalls).toBe(4)
    expect(metrics.tokenizedCharacters).toBeGreaterThan(0)
    expect(metrics.tokenizationMs).toBeGreaterThanOrEqual(0)
    expect(JSON.stringify(metrics)).not.toContain('private message')
    expect(currentContextDiagnostics()).toBeUndefined()
  })

  it('restores nested scopes after failure and isolates their counters', () => {
    const failure = new Error('failed operation')
    let inner!: ContextDiagnostics
    const { metrics } = capture(() => {
      countContextTokens('outer')
      expect(() => collectContextDiagnostics(() => {
        countContextTokens('inner')
        throw failure
      }, (value) => { inner = value })).toThrow(failure)
      countContextTokens('outer again')
    })
    expect(metrics.tokenizationCalls).toBe(2)
    expect(inner.tokenizationCalls).toBe(1)
    expect(currentContextDiagnostics()).toBeUndefined()
  })

  it.each([false, true])('preserves context behavior and reports stages (layered=%s)', (layeredEnabled) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    const messages: ContextMessage[] = [
      { id: 'diag-system', role: 'system', content: 'System', createdAt: '2026-01-01T00:00:00.000Z' },
      ...Array.from({ length: 16 }, (_, index): ContextMessage => ({
        id: 'diag-' + index, role: index % 2 ? 'assistant' : 'user', content: 'Historical paragraph. '.repeat(20),
        createdAt: '2026-01-01T00:00:00.000Z',
      })),
    ]
    const model = { ...defaultModelConfig, modelMaxContext: 10000 }
    const config = { ...defaultContextManagementConfig, layeredEnabled, maxInputTokens: 300,
      hotTokenBudget: 600, warmTokenBudget: 100, recentKeepRounds: 1 }
    const expected = manageContext(messages, [], model, config)
    const { result, metrics } = capture(() => manageContext(messages, [], model, config))
    expect(result).toEqual(expected)
    expect(metrics.tokenizationCalls).toBeGreaterThan(0)
    expect(metrics.stages).toHaveProperty('custom-strategy')
    expect(metrics.stages).toHaveProperty('initial-count')
    expect(metrics.stages).toHaveProperty('final-count')
    if (layeredEnabled) {
      for (const name of ['partition', 'candidate-sort', 'hot-rebalance', 'warm-sort', 'warm-compression']) {
        expect(metrics.stages[name]).toBeGreaterThanOrEqual(0)
      }
    }
  })
})
