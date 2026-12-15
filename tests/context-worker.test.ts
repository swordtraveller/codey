import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextWorkerClient } from '../src/main/context-worker-client'
import type { ContextWorkerInput, ContextWorkerOutput } from '../src/main/context-worker-protocol'
import { manageContext } from '../src/main/context'
import { buildContextDebugSnapshot } from '../src/main/context-snapshot'
import { defaultContextManagementConfig, defaultModelConfig } from '../src/shared/types'
import { createSourceContextWorker } from './helpers/context-worker'

// Real workers initialize their tokenizer; allow for parallel CI startup load.
vi.setConfig({ testTimeout: 30_000 })

const clients: ContextWorkerClient[] = []
afterEach(() => { for (const client of clients.splice(0)) client.dispose() })
function client(factory = createSourceContextWorker): ContextWorkerClient {
  const result = new ContextWorkerClient(factory)
  clients.push(result)
  return result
}
function input(layeredEnabled = true): ContextWorkerInput {
  return {
    messages: [
      { id: 'worker-system', role: 'system', content: 'Keep code and error details intact.', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'worker-user', role: 'user', content: 'Build the project.\n```sh\ndotnet build NetDb.slnx\n```', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'worker-assistant', role: 'assistant', content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'command_run', arguments: '{"command":"dotnet build NetDb.slnx"}' } }] },
      { id: 'worker-tool', role: 'tool', tool_call_id: 'call-1', content: 'Build succeeded.' },
    ],
    tools: [{ type: 'function', function: { name: 'command_run', parameters: { type: 'object' } } }],
    modelConfig: { ...defaultModelConfig, modelMaxContext: 32000 },
    contextConfig: { ...defaultContextManagementConfig, layeredEnabled, hotTokenBudget: 16000 },
    runtime: { roundId: 'round', roundCount: 1, latestUserMessageId: 'worker-user' },
    snapshot: { requestId: 'request', roundId: 'round', roundCount: 1 },
    diagnostics: true,
  }
}
function withoutTimestamps(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, item) => ['createdAt', 'enteredHotAt', 'lastAccessedAt'].includes(key) ? undefined : item))
}

describe('context worker', () => {
  it.each([false, true])('preserves context results, tools and snapshots (layered=%s)', async (layered) => {
    const request = input(layered)
    const expected = manageContext(structuredClone(request.messages), request.tools, request.modelConfig, request.contextConfig, request.runtime)
    const snapshot = buildContextDebugSnapshot(expected, request.contextConfig, 'request', 'round', 1)
    const result = await client().run(request)
    expect(withoutTimestamps(result.managed)).toEqual(withoutTimestamps(expected))
    expect(withoutTimestamps(result.snapshot)).toEqual(withoutTimestamps(snapshot))
    expect(result.timings.map((timing) => timing.phase)).toEqual(['context-diagnostics', 'context-snapshot-build'])
    expect(result.timings[0].diagnostics!.messageCacheMisses).toBeGreaterThan(0)
    expect(result.timings[1].diagnostics!.messageCacheMisses).toBe(0)
  })

  it('reuses tokenization across structured clones and context metadata changes', async () => {
    const worker = client()
    const request = input()
    await worker.run(request)
    const next = structuredClone(request)
    next.messages.forEach((message) => { message.reuseCount = 5; message.lastAccessedAt = '2026-12-12T00:00:00.000Z' })
    const reused = await worker.run(next)
    expect(reused.timings[0].diagnostics!.messageCacheMisses).toBe(0)
    expect(reused.timings[0].diagnostics!.messageCacheHits).toBeGreaterThan(0)
    next.messages[1].content = 'Changed request.'
    const changed = await worker.run(next)
    expect(changed.timings[0].diagnostics!.messageCacheMisses).toBe(1)
  })

  it('keeps the main event loop responsive and cancels a worker during CPU work', async () => {
    let started!: () => void
    const busy = new Promise<void>((resolve) => { started = resolve })
    let exited!: () => void
    const exit = new Promise<void>((resolve) => { exited = resolve })
    const worker = client(() => {
      const thread = new Worker(`
        const { parentPort } = require('node:worker_threads');
        parentPort.on('message', () => {
          parentPort.postMessage({ busy: true });
          const end = Date.now() + 10000;
          while (Date.now() < end) {}
        });
      `, { eval: true })
      thread.on('message', (message) => { if (message.busy) started() })
      thread.on('exit', exited)
      return thread
    })
    const controller = new AbortController()
    let settled = false
    const result = worker.run(input(), controller.signal)
    const rejection = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    void result.then(() => { settled = true }, () => { settled = true })
    await busy
    // This timer runs while the worker is in a synchronous CPU loop.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    controller.abort()
    await rejection
    await exit
    await expect(worker.run(input())).rejects.toThrow('closed')
  })

  it('does not start a worker for an already cancelled request', async () => {
    const factory = vi.fn(createSourceContextWorker)
    const controller = new AbortController()
    controller.abort()
    await expect(client(factory).run(input(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(factory).not.toHaveBeenCalled()
  })

  it.each(['error', 'exit'] as const)('rejects pending requests on worker %s and ignores late responses', async (event) => {
    const thread = Object.assign(new EventEmitter(), { postMessage: vi.fn(), terminate: vi.fn(async () => 0) })
    const worker = client(() => thread as unknown as Worker)
    const pending = worker.run(input())
    const rejection = expect(pending).rejects.toThrow(event === 'error' ? 'failed' : 'exited unexpectedly')
    thread.emit(event, event === 'error' ? new Error('failed') : 1)
    thread.emit('message', { id: 1, ok: true, output: {} as ContextWorkerOutput })
    await rejection
    expect(thread.terminate).toHaveBeenCalledOnce()
  })
})
