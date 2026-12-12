import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTemporaryDirectory, removeTemporaryDirectory } from './helpers'
import { currentContextDiagnostics } from '../src/main/context-diagnostics'
import { countContextTokens } from '../src/main/context-utils'

const state = vi.hoisted(() => ({ directory: '' }))
vi.mock('electron', () => ({ app: { getPath: () => state.directory } }))
import { flushPerformanceTraces, setPerformanceTracingEnabled, traceSynchronousOperation } from '../src/main/performance-trace'

async function events(): Promise<Array<{ phase: string; durationMs: number; data: Record<string, unknown> }>> {
  await flushPerformanceTraces()
  const contents = await readFile(join(state.directory, 'performance-traces.jsonl'), 'utf8')
  return contents.trim().split('\n').map((line) => JSON.parse(line))
}

const event = { traceId: 'test-request', scope: 'agent' as const, phase: 'prepare', data: { requestIndex: 2 } }

describe('performance tracing', () => {
  beforeEach(async () => {
    state.directory = await createTemporaryDirectory('codey-performance-')
  })
  afterEach(async () => {
    setPerformanceTracingEnabled(false)
    vi.useRealTimers()
    vi.restoreAllMocks()
    await flushPerformanceTraces()
    await removeTemporaryDirectory(state.directory)
  })

  it('skips collection and timers when disabled', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    expect(traceSynchronousOperation(event, () => {
      expect(currentContextDiagnostics()).toBeUndefined()
      return 42
    }, true)).toBe(42)
    expect(vi.getTimerCount()).toBe(0)
    await expect(events()).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('records aggregate token diagnostics and failures without swallowing exceptions', async () => {
    setPerformanceTracingEnabled(true)
    const tokens = traceSynchronousOperation(event, () => countContextTokens('private input'), true)
    expect(tokens).toBeGreaterThan(0)
    const failure = new Error('original failure')
    expect(() => traceSynchronousOperation({ ...event, phase: 'failed' }, () => { throw failure }, true)).toThrow(failure)
    const logged = await events()
    expect(logged).toHaveLength(2)
    expect(logged[0].data).toMatchObject({ requestIndex: 2, succeeded: true, tokenizationCalls: 1 })
    expect(logged[1].data.succeeded).toBe(false)
    expect(JSON.stringify(logged)).not.toContain('private input')
    expect(currentContextDiagnostics()).toBeUndefined()
  })

  it('records only significant loop delays and resets monitoring on re-enable', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    setPerformanceTracingEnabled(true)
    setPerformanceTracingEnabled(true)
    expect(vi.getTimerCount()).toBe(1)
    now = 1000
    vi.advanceTimersByTime(1000)
    now = 3500
    vi.advanceTimersByTime(1000)
    setPerformanceTracingEnabled(false)
    expect(vi.getTimerCount()).toBe(0)
    now = 10000
    setPerformanceTracingEnabled(true)
    now = 11000
    vi.advanceTimersByTime(1000)
    const logged = await events()
    expect(logged).toHaveLength(1)
    expect(logged[0]).toMatchObject({ phase: 'event-loop-delay', durationMs: 1500 })
    expect(logged[0].data).toMatchObject({ sampleIntervalMs: 1000, intervalStartedAt: expect.any(String), intervalEndedAt: expect.any(String) })
  })
})
