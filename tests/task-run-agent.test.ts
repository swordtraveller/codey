import { createAgentRuntime } from '../src/core/runtime/agent-runtime'
import { runBudget } from '../src/main/agent-limits'
import { requestAuditVerdict } from '../src/main/command-audit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultContextManagementConfig, defaultModelConfig, type Project } from '../src/shared/types'
import type { CommandExecutorRuntime } from '../src/main/command-executor'
import { executeAgentToolProviders, type AgentToolProvider } from '../src/main/agent-tool-provider'
import type { RunEventPayload } from '../src/shared/task-run'

// Real workers initialize their tokenizer; allow for parallel CI startup load.
vi.setConfig({ testTimeout: 30_000 })

vi.mock('electron', () => ({ app: { isPackaged: true, getPath: (name: string) => name === 'logs' ? '.agent_tmp/test-logs/task-run-agent' : '.' } }))
vi.mock('../src/main/project-detection', () => ({
  detectProjectFolders: vi.fn(async () => []), formatProjectDetections: vi.fn(() => []),
}))

vi.mock('../src/main/context-worker-client', async (importOriginal) => {
  const { ContextWorkerClient } = await importOriginal<typeof import('../src/main/context-worker-client')>()
  const { createSourceContextWorker } = await import('./helpers/context-worker')
  return { ContextWorkerClient: class extends ContextWorkerClient {
    constructor() { super(createSourceContextWorker) }
  } }
})

import { develop, requestCompletion } from '../src/main/agent'

const project: Project = {
  id: 'project', name: 'Project', archived: false, defaultModelConfigId: null,
  contextConfigOverride: null, commandExecutionDefault: null, agentLimitsDefault: null,
  skillSelection: { enabledIds: [], disabledIds: [] },
  knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
  folders: [{ id: 'folder', path: 'D:/project' }], pythonEnvironmentFolderId: null, conversations: [],
}
const model = {
  ...defaultModelConfig, id: 'model', baseUrl: 'https://model.example/v1', apiKey: 'key', modelName: 'model',
  chain: [{
    modelId: 'model', label: 'Friendly model', providerId: 'provider', providerName: 'Provider', baseUrl: 'https://model.example/v1', apiKey: 'key', modelName: 'model',
  }], retriesPerModel: 1,
}
const contextConfig = { ...defaultContextManagementConfig, layeredEnabled: true, hotTokenBudget: 64_000 }
const history = [{ id: 'user', role: 'user' as const, content: 'Remember my confirmed preference.' }]

function toolDelta(...ids: string[]): object {
  return { tool_calls: ids.map((id, index) => ({
    index, id, type: 'function', function: { name: 'todo', arguments: '{"action":"get"}' },
  })) }
}

function response(delta: object): Response {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}


afterEach(() => vi.unstubAllGlobals())

describe('TaskRun agent event integration', () => {
  it('records each actual retry and fallback with its own call ID and model', async () => {
    const events: RunEventPayload[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(response({ content: 'Done' }))
    vi.stubGlobal('fetch', fetchMock)
    await requestCompletion({ ...model, chain: [model.chain[0], { ...model.chain[0], modelId: 'backup', modelName: 'backup', label: 'backup' }] },
      history, [], undefined, undefined, { requestIndex: 2, onRunEvent: async (event) => { events.push(event) } })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const calls = events.filter((event) => event.type === 'model-call')
    expect(calls.map(({ model, phase, attempt, requestIndex }) => [model, phase, attempt, requestIndex])).toEqual([
      ['model', 'started', 1, 2], ['model', 'failed', 1, 2],
      ['model', 'started', 2, 2], ['model', 'failed', 2, 2],
      ['backup', 'started', 1, 2], ['backup', 'finished', 1, 2],
    ])
    expect(new Set(calls.map((event) => event.callId)).size).toBe(3)
    for (let i = 0; i < calls.length; i += 2) expect(calls[i].callId).toBe(calls[i + 1].callId)
    expect(calls[0]).toMatchObject({ modelName: 'model', modelLabel: 'Friendly model', modelId: 'model', providerId: 'provider', provider: 'Provider' })
    for (const call of calls) {
      if (call.phase === 'started') expect(call.durationMs).toBeUndefined()
      else {
        expect(call.durationMs).toBeGreaterThanOrEqual(0)
        expect(Number.isFinite(call.durationMs)).toBe(true)
      }
    }
    const success = calls.at(-1)!
    expect(success.firstTokenMs).toBeGreaterThanOrEqual(0)
    expect(success.firstTokenMs).toBeLessThanOrEqual(success.durationMs!)
    expect(calls[1].firstTokenMs).toBeUndefined()

  })

  it('does not retry a successful model request when recording its end fails', async () => {
    const fetchMock = vi.fn(async () => response({ content: 'Done' }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(requestCompletion(model, history, [], undefined, undefined, {
      onRunEvent: async (event) => {
        if (event.type === 'model-call' && event.phase === 'finished') throw new Error('journal unavailable')
      },
    })).rejects.toThrow('journal unavailable')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('closes an interrupted batch and pairs every call with a stopped result', async () => {
    const controller = new AbortController()
    const events: RunEventPayload[] = []
    vi.stubGlobal('fetch', vi.fn(async () => response(toolDelta('todo-call', 'pending-call'))))
    const execute = vi.fn(async () => { controller.abort(); throw new Error('stopped') })
    const result = await develop(project, model, contextConfig,
      { modelRequestsPerRound: 3, toolCallsPerRequest: 4 }, history, undefined, undefined, {
        conversationId: 'conversation', signal: controller.signal, latestUserMessageId: 'user',
        onRunEvent: async (event) => { events.push(event) },
        todoProvider: { tools: [], execute },
      })
    expect(result.stopped).toBe(true)
    expect(events.filter((event) => event.type === 'tool-call')).toEqual([
      { type: 'tool-call', toolCallId: 'todo-call', name: 'todo', phase: 'started' },
      { type: 'tool-call', toolCallId: 'todo-call', name: 'todo', phase: 'finished', failed: true, cancelled: true },
    ])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(result.agentMessages?.filter((message) => message.role === 'tool').map((message) => [message.toolCallId, message.content])).toEqual([
      ['todo-call', 'Stopped by user before completion'], ['pending-call', 'Stopped by user before completion'],
    ])
  })
  it('rejects an overflowing batch without side effects and accepts a corrected request', async () => {
    const events: RunEventPayload[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(toolDelta('rejected-1', 'rejected-2')))
      .mockResolvedValueOnce(response(toolDelta('accepted')))
      .mockResolvedValueOnce(response({ content: 'Done' }))
    vi.stubGlobal('fetch', fetchMock)
    const execute = vi.fn<AgentToolProvider['execute']>(async () => 'Current todo list')
    const result = await develop(project, model, contextConfig,
      { modelRequestsPerRound: 3, toolCallsPerRequest: 1 }, history, undefined, undefined, {
        conversationId: 'conversation', latestUserMessageId: 'user',
        onRunEvent: async (event) => { events.push(event) }, todoProvider: { tools: [], execute },
      })
    expect(result.error).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[0]).toMatchObject({ id: 'accepted' })
    const correctionRequest = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(correctionRequest.messages.filter((message: { role: string }) => message.role === 'tool')).toEqual([
      expect.objectContaining({ tool_call_id: 'rejected-1', content: expect.stringContaining('None of them were executed') }),
      expect.objectContaining({ tool_call_id: 'rejected-2', content: expect.stringContaining('None of them were executed') }),
    ])
    expect(events.filter((event) => event.type === 'tool-call').map((event) => [event.toolCallId, event.phase])).toEqual([
      ['accepted', 'started'], ['accepted', 'finished'],
    ])
  })

  it('rejects tools on the last request and can continue with intact call/result history', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(toolDelta('budget-rejected')))
      .mockResolvedValueOnce(response({ content: 'Resumed successfully' }))
    vi.stubGlobal('fetch', fetchMock)
    const execute = vi.fn(async () => 'Must not execute')
    const runtime = { conversationId: 'conversation', latestUserMessageId: 'user', todoProvider: { tools: [], execute } }
    const limits = { modelRequestsPerRound: 1, toolCallsPerRequest: 4 }
    const exhausted = await develop(project, model, contextConfig, limits, history, undefined, undefined, runtime)
    expect(exhausted.error).toContain('model-request limit')
    expect(exhausted.agentMessages).toContainEqual(expect.objectContaining({
      role: 'tool', toolCallId: 'budget-rejected', content: expect.stringContaining('not allowed on the final model request'),
    }))
    const resumed = await develop(project, model, contextConfig, limits, exhausted.agentMessages!, undefined, undefined, runtime)
    expect(resumed.error).toBeUndefined()
    expect(resumed.agentMessages?.at(-1)).toMatchObject({ role: 'assistant', content: 'Resumed successfully' })
    expect(execute).not.toHaveBeenCalled()
    const resumedRequest = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(resumedRequest.messages).toContainEqual(expect.objectContaining({
      role: 'assistant', tool_calls: [expect.objectContaining({ id: 'budget-rejected' })],
    }))
    expect(resumedRequest.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'budget-rejected' }))
  })

  it('records a failed tool result and lets the model recover without replaying the tool', async () => {
    const events: RunEventPayload[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(toolDelta('failed-call')))
      .mockResolvedValueOnce(response({ content: 'Explained the failure' }))
    vi.stubGlobal('fetch', fetchMock)
    const execute = vi.fn(async () => { throw new Error('resource unavailable') })
    const result = await develop(project, model, contextConfig,
      { modelRequestsPerRound: 3, toolCallsPerRequest: 4 }, history, undefined, undefined, {
        conversationId: 'conversation', latestUserMessageId: 'user',
        onRunEvent: async (event) => { events.push(event) }, todoProvider: { tools: [], execute },
      })
    expect(result.error).toBeUndefined()
    expect(execute).toHaveBeenCalledTimes(1)
    expect(events.filter((event) => event.type === 'tool-call')).toEqual([
      { type: 'tool-call', toolCallId: 'failed-call', name: 'todo', phase: 'started' },
      { type: 'tool-call', toolCallId: 'failed-call', name: 'todo', phase: 'finished', failed: true },
    ])
    const recoveryRequest = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(recoveryRequest.messages).toContainEqual(expect.objectContaining({
      role: 'tool', tool_call_id: 'failed-call', content: 'Error: resource unavailable',
    }))
    expect(result.agentMessages?.at(-1)).toMatchObject({ role: 'assistant', content: 'Explained the failure' })
  })
})

describe('provider usage capture', () => {
  const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 } }
  const expected = { source: 'provider', inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 40, reasoningOutputTokens: 5 }
  const sse = (chunks: object[], done = true): Response => new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : ''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
  const completed = { choices: [{ delta: { content: 'Done' } }] }
  async function capture(fetchMock: ReturnType<typeof vi.fn>, config = { ...model, retriesPerModel: 0 }): Promise<RunEventPayload[]> {
    vi.stubGlobal('fetch', fetchMock)
    const events: RunEventPayload[] = []
    await requestCompletion(config, history, [], undefined, undefined, {
      onRunEvent: async (event) => { events.push(event) },
    }).catch(() => undefined)
    return events.filter((event) => event.type === 'model-call' && event.phase !== 'started')
  }
  it('requests usage and captures usage-only SSE trailers without adding repeated cumulative counters', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(sse([
      { ...completed, usage: { prompt_tokens: 100, completion_tokens: 2 } },
      { choices: [], usage }, { choices: [], usage },
    ]))
    const events = await capture(fetchMock)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).stream_options).toEqual({ include_usage: true })
    expect(events).toMatchObject([{ phase: 'finished', usage: expected }])
  })
  it('captures JSON response usage and genuine zeros', async () => {
    const events = await capture(vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: 'Done' } }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }))))
    expect(events).toMatchObject([{ phase: 'finished', usage: { source: 'provider', inputTokens: 0, outputTokens: 0, totalTokens: 0 } }])
  })
  it('preserves usage on interrupted streams and resets it before retry', async () => {
    const events = await capture(vi.fn().mockResolvedValueOnce(sse([{ ...completed, usage }], false))
      .mockResolvedValueOnce(sse([completed])), { ...model, retriesPerModel: 1 })
    expect(events).toMatchObject([{ phase: 'failed', usage: expected }, { phase: 'finished', usage: undefined }])
  })
  it.each(['http', 'json', 'sse'] as const)('preserves usage on %s provider errors', async (mode) => {
    const body = { error: { message: 'Request rejected' }, usage }
    const response = mode === 'sse' ? sse([body], false) : new Response(JSON.stringify(body), { status: mode === 'http' ? 403 : 200 })
    expect(await capture(vi.fn().mockResolvedValueOnce(response))).toMatchObject([{ phase: 'failed', usage: expected }])
  })
  it('retains reported usage when the user cancels after a response arrives', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(sse([{ ...completed, usage }])))
    const events: RunEventPayload[] = []
    await expect(requestCompletion({ ...model, retriesPerModel: 0 }, history, [], () => controller.abort(), controller.signal,
      { onRunEvent: async (event) => { events.push(event) } })).rejects.toThrow('Operation stopped')
    expect(events.at(-1)).toMatchObject({ phase: 'failed', usage: expected })
  })
  it('handles absent and malformed usage as unknown without failing the conversation', async () => {
    expect(await capture(vi.fn().mockResolvedValueOnce(sse([{ ...completed, usage: { prompt_tokens: -1, total_tokens: 'bad' } }]))))
      .toMatchObject([{ phase: 'finished', usage: undefined }])
  })
  it('retries explicit unsupported usage options once without that parameter and records both attempts', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Unknown parameter: 'stream_options'" } }), { status: 400 }))
      .mockResolvedValueOnce(sse([completed]))
    const events = await capture(fetchMock)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('stream_options')
    expect(events).toMatchObject([{ phase: 'failed', attempt: 1 }, { phase: 'finished', attempt: 2 }])
    expect(new Set(events.map((event) => event.type === 'model-call' && event.callId)).size).toBe(2)
  })
  it('does not add a compatibility retry for unrelated errors', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Unsupported model' } }), { status: 400 }))
    expect(await capture(fetchMock)).toMatchObject([{ phase: 'failed' }])
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})


describe('audit identity after main-model failover', () => {
  it('uses the successful member name before executing tools', async () => {
    const commandRuntime: CommandExecutorRuntime = {
      conversationId: 'conversation', sessionModelName: 'model',
      resolveAuditModel: async () => undefined,
      requestConfirmation: async () => ({ approved: false, timeoutSeconds: 60 }),
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(response(toolDelta('check-identity')))
      .mockResolvedValueOnce(response({ content: 'Done' }))
    vi.stubGlobal('fetch', fetchMock)
    const execute = vi.fn(async () => {
      expect(commandRuntime.sessionModelName).toBe('backup')
      return 'checked'
    })
    const result = await develop(project,
      { ...model, chain: [model.chain[0], { ...model.chain[0], modelId: 'backup', modelName: 'backup' }] },
      contextConfig, { modelRequestsPerRound: 3, toolCallsPerRequest: 4 }, history,
      undefined, undefined, { conversationId: 'conversation', commandRuntime, todoProvider: { tools: [], execute } })
    expect(result.error).toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
    expect(commandRuntime.sessionModelName).toBe('backup')
  })
})


describe('unresponsive model transport cancellation', () => {
  afterEach(() => vi.useRealTimers())

  it('stops a fetch that ignores abort and consumes its late response without publishing', async () => {
    const controller = new AbortController()
    let resolve!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((done) => { resolve = done }))
    vi.stubGlobal('fetch', fetchMock)
    const update = vi.fn()
    const events: RunEventPayload[] = []
    const pending = requestCompletion(model, history, [], update, controller.signal,
      { onRunEvent: async (event) => { events.push(event) } })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    const rejected = expect(pending).rejects.toThrow('Operation stopped')
    controller.abort()
    await rejected
    const cancel = vi.fn()
    resolve(new Response(new ReadableStream({ cancel })))
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    expect(update).not.toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({ phase: 'failed', reason: 'Operation stopped' })
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each(['text/event-stream', 'application/json'])('stops a stalled %s response body', async (contentType) => {
    const controller = new AbortController()
    const cancel = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ cancel }),
      { headers: { 'content-type': contentType } })))
    const pending = requestCompletion(model, history, [], undefined, controller.signal)
    const rejected = expect(pending).rejects.toThrow('Operation stopped')
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort()
    await rejected
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('times out a stuck stream and fails over exactly once without waiting for transport abort', async () => {
    vi.useFakeTimers()
    const cancel = vi.fn()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/event-stream' } }))
      .mockResolvedValueOnce(response({ content: 'Recovered' }))
    vi.stubGlobal('fetch', fetchMock)
    const events: RunEventPayload[] = []
    const pending = requestCompletion({ ...model, retriesPerModel: 0,
      chain: [model.chain[0], { ...model.chain[0], modelId: 'backup', label: 'backup' }] }, history, [], undefined, undefined,
      { onRunEvent: async (event) => { events.push(event) } })
    await vi.advanceTimersByTimeAsync(180_001)
    expect((await pending).choices?.[0]?.message?.content).toBe('Recovered')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(events.filter((event) => event.type === 'model-call').map((event) => event.phase)).toEqual(['started', 'failed', 'started', 'finished'])
  })

  it('retains partial text in the final result and context when stopped mid-stream', async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Saved partial reply"}}]}\n\n')) }, cancel,
    }), { headers: { 'content-type': 'text/event-stream' } })))
    const result = await develop(project, model, contextConfig,
      { modelRequestsPerRound: 3, toolCallsPerRequest: 4 }, history,
      (update) => { if (update.type === 'replace-stream') controller.abort() }, undefined,
      { conversationId: 'conversation', signal: controller.signal })
    expect(result.stopped).toBe(true)
    expect(result.timeline).toContainEqual({ type: 'block', block: { type: 'content', content: 'Saved partial reply' } })
    expect(result.agentMessages.at(-1)).toMatchObject({ role: 'assistant', content: 'Saved partial reply' })
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('Agent kernel admissions through the execution loop', () => {
  const limits = { modelRequestsPerRound: 3, toolCallsPerRequest: 2 }
  const todo = { type: 'function', function: { name: 'todo' } }
  const start = (budget = runBudget(limits, model), tools: string[] = ['todo']) => createAgentRuntime({
    taskId: 'task', runId: 'run', maxDepth: 0, timeoutMs: 30_000, tools, budget,
  })

  it('preserves logical round limits but charges compatibility, retry and audit attempts separately', async () => {
    const budget = runBudget(limits, model, model)
    expect(budget).toEqual({ requests: 3, attempts: 27, toolCalls: 6, children: 0 })
    const selectable = { ...model, retriesPerModel: 4, chain: [...model.chain, { ...model.chain[0]!, modelId: 'backup' }] }
    expect(runBudget(limits, model, model, [selectable])).toEqual({ requests: 3, attempts: 54, toolCalls: 6, children: 0 })
    const kernel = start(budget)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('stream_options unsupported', { status: 400 }))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(response({ content: 'Done' }))
      .mockResolvedValueOnce(new Response('unsupported response_format', { status: 422 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"verdict":"allow"}' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await develop(project, model, contextConfig, limits, history, undefined, undefined,
      { conversationId: 'conversation', agent: kernel.root })
    expect(result.error).toBeUndefined()
    expect(kernel.remaining()).toMatchObject({ requests: 2, attempts: 24 })
    const verdict = await requestAuditVerdict({
      target: model, command: 'echo test', workspacePath: '.', environment: 'test', sessionModelName: 'other',
      timeoutSeconds: 60, durationGateSeconds: 120, signal: kernel.root.signal, chargeAttempt: kernel.root.chargeAttempt,
    })
    expect(verdict.status).toBe('allow')
    expect(kernel.remaining()).toEqual({ ...budget, requests: 2, attempts: 22 })
    expect(fetchMock).toHaveBeenCalledTimes(5)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('does not send a retry or failover after the last attempt, even for a compatibility error', async () => {
    const kernel = start({ ...runBudget(limits, model), attempts: 1 })
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('stream_options unsupported', { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(requestCompletion({ ...model, chain: [...model.chain, { ...model.chain[0], modelId: 'backup' }] },
      history, [], undefined, kernel.root.signal, { agent: kernel.root })).rejects.toThrow('budget exhausted')
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(kernel.root.snapshot().state).toBe('budget_exhausted')
  })

  it('filters the advertised tools and blocks a fabricated call before the external provider runs', async () => {
    const kernel = start(runBudget(limits, model), [])
    const execute = vi.fn(async () => 'unexpected')
    const fetchMock = vi.fn().mockResolvedValueOnce(response(toolDelta('denied'))).mockResolvedValueOnce(response({ content: 'Done' }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await develop(project, model, contextConfig, limits, history, undefined, undefined,
      { conversationId: 'conversation', agent: kernel.root, todoProvider: { tools: [todo], execute } })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).tools).toEqual([])
    expect(execute).not.toHaveBeenCalled()
    expect(result.agentMessages.find(message => message.role === 'tool')?.content).toContain('Tool not permitted')
    expect(kernel.remaining().toolCalls).toBe(6)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('pairs pending calls and reports exhaustion rather than a user stop when the tool budget is spent', async () => {
    const kernel = start({ ...runBudget(limits, model), toolCalls: 1 })
    const execute = vi.fn(async () => 'ok')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(toolDelta('first', 'second'))))
    const result = await develop(project, model, contextConfig, limits, history, undefined, undefined,
      { conversationId: 'conversation', agent: kernel.root, todoProvider: { tools: [todo], execute } })
    expect(execute).toHaveBeenCalledOnce()
    expect(result.stopped).toBe(false)
    expect(result.error).toContain('budget exhausted')
    expect(result.agentMessages.filter(m => m.role === 'tool').map(m => m.content)).toEqual(['ok', result.error])
  })

  it('cancels an in-flight provider request even when a separate caller signal was supplied', async () => {
    const kernel = start()
    const caller = new AbortController()
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    const pending = requestCompletion(model, history, [], undefined, caller.signal, { agent: kernel.root })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    kernel.cancel(kernel.root.agentId)
    await expect(pending).rejects.toThrow('Operation stopped')
    expect(caller.signal.aborted).toBe(false)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('does not fall through to another provider after cancellation', async () => {
    const kernel = start()
    const next = vi.fn(async () => 'unexpected')
    const pending = executeAgentToolProviders([
      { tools: [], execute: async () => { kernel.cancel(kernel.root.agentId); return undefined } },
      { tools: [], execute: next },
    ], { id: 'call', type: 'function', function: { name: 'todo', arguments: '{}' } }, kernel.root.signal)
    await expect(pending).rejects.toThrow('cancelled')
    expect(next).not.toHaveBeenCalled()
  })

  it('stops waiting for an uncooperative tool and ignores its late value', async () => {
    const kernel = start()
    let release!: (value: string) => void
    const execute = vi.fn(() => new Promise<string>(resolve => { release = resolve }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(toolDelta('blocked'))))
    const pending = develop(project, model, contextConfig, limits, history, undefined, undefined,
      { conversationId: 'conversation', agent: kernel.root, todoProvider: { tools: [todo], execute } })
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce(), { timeout: 15_000 })
    kernel.cancel(kernel.root.agentId)
    const result = await pending
    release('late output')
    await Promise.resolve()
    expect(result.stopped).toBe(true)
    expect(result.agentMessages.at(-1)?.content).toBe('Stopped by user before completion')
  })
})
