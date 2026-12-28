import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultContextManagementConfig, defaultModelConfig, type Project } from '../src/shared/types'

// Real workers initialize their tokenizer; allow for parallel CI startup load.
vi.setConfig({ testTimeout: 30_000 })

vi.mock('electron', () => ({ app: { isPackaged: true, getPath: () => '.agent_tmp/test-logs/observation-agent' } }))
vi.mock('../src/main/project-detection', () => ({
  detectProjectFolders: vi.fn(async () => []),
  formatProjectDetections: vi.fn(() => []),
}))

vi.mock('../src/main/context-worker-client', async (importOriginal) => {
  const { ContextWorkerClient } = await importOriginal<typeof import('../src/main/context-worker-client')>()
  const { createSourceContextWorker } = await import('./helpers/context-worker')
  return { ContextWorkerClient: class extends ContextWorkerClient {
    constructor() { super(createSourceContextWorker) }
  } }
})

import { develop } from '../src/main/agent'
import { ObservationUnavailableError, type Observe } from '../src/main/window-observer'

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
    modelId: 'model', label: 'model', baseUrl: 'https://model.example/v1', apiKey: 'key', modelName: 'model',
  }], retriesPerModel: 1,
}
const contextConfig = { ...defaultContextManagementConfig, layeredEnabled: true, hotTokenBudget: 64_000 }
const history = [{ id: 'user', role: 'user' as const, content: 'What do you see?' }]

function response(delta: object): Response {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

afterEach(() => vi.unstubAllGlobals())

const image = { id: 'shot', name: 'shot.png', mediaType: 'image/png' as const, dataUrl: 'data:image/png;base64,c2hvdA==' }
const capture = { screenshotMs: 17, accessibilityMs: 25, controlCount: 1, width: 640, height: 480, imageBytes: 4 }
const frame = { capture, title: 'Test Window', controls: 'Edit: 验收 763', image }
function run(observe: Observe, supportsImageInput = true, layeredEnabled = true, withHistory = false) {
  const snapshot = vi.fn()
  const checkpoint = vi.fn(async () => {})
  const result = develop(project, { ...model, supportsImageInput }, { ...contextConfig, layeredEnabled },
    { modelRequestsPerRound: 3, toolCallsPerRequest: 4 }, withHistory ? [
      { id: 'old', role: 'user', content: 'Previous question' },
      { id: 'reply', role: 'assistant', content: 'Previous reply' }, ...history,
    ] : history, undefined, snapshot, {
      conversationId: 'conversation', latestUserMessageId: 'user', observe, onCheckpoint: checkpoint,
      hotLongTermContent: 'DO NOT INCLUDE LONG TERM',
    })
  return { result, snapshot, checkpoint }
}

describe('read-only observation agent', () => {
  it.each([true, false])('sends current evidence only in a tool-free request (layered: %s)', async layered => {
    const fetch = vi.fn(async (_url, _init: RequestInit) => response({ content: 'Read.' }))
    vi.stubGlobal('fetch', fetch)
    const observe = vi.fn(async () => frame)
    const { result, snapshot, checkpoint } = run(observe, true, layered)
    const completed = await result
    expect(completed.error).toBeUndefined()
    expect(completed.observation?.capture).toEqual(capture)
    expect(completed.observation?.captureMs).toBeGreaterThanOrEqual(0)
    const tokens = completed.observation!.estimatedTokens!
    expect(tokens.controls).toBeGreaterThan(0)
    expect(tokens.totalInput).toBeGreaterThan(tokens.imageBudget)
    expect(tokens.history).toBe(0)
    expect(JSON.stringify(completed.observation)).not.toContain(frame.title)
    expect(observe).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetch.mock.calls[0][1].body))
    expect(body.tools).toBeUndefined()
    expect(body.tool_choice).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('DO NOT INCLUDE LONG TERM')
    expect(body.messages.at(-1).content).toEqual([
      { type: 'text', text: expect.stringContaining(frame.controls) },
      { type: 'image_url', image_url: { url: image.dataUrl } },
    ])
    expect(snapshot).not.toHaveBeenCalled()
    expect(checkpoint).toHaveBeenCalled()
    const stored = JSON.stringify([history, completed, checkpoint.mock.calls])
    expect(stored).not.toContain(frame.controls)
    expect(stored).not.toContain(image.dataUrl)
  })

  it('separates retained chat history from an image-only observation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ content: 'Read.' })))
    const completed = await run(async () => ({ ...frame, controls: '', capture: { ...capture, controlCount: 0 } }),
      true, true, true).result
    const tokens = completed.observation!.estimatedTokens!
    expect(tokens.controls).toBe(0)
    expect(tokens.history).toBeGreaterThan(0)
  })

  it('does not read for a text-only model or call a model when observation fails', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const observe = vi.fn(async () => { throw new Error('closed') })
    expect((await run(observe, false).result).error).toContain('Image input required')
    expect(observe).not.toHaveBeenCalled()
    expect((await run(observe).result).error).toContain('closed')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns a pause, not an error or fabricated assistant message, before any model request', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const paused = await run(async () => { throw new ObservationUnavailableError() }).result
    expect(paused.observationPaused).toBe(true)
    expect(paused.error).toBeUndefined()
    expect(paused.stopped).toBe(false)
    expect(paused.observation).toEqual({ captureMs: expect.any(Number) })
    expect(paused.timeline).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects unsolicited tool calls rather than entering a second step', async () => {
    const fetch = vi.fn(async () => response({ tool_calls: [{
      index: 0, id: 'unexpected', type: 'function', function: { name: 'list_files', arguments: '{}' },
    }] }))
    vi.stubGlobal('fetch', fetch)
    const result = await run(async () => frame).result
    expect(result.error).toContain('Tool calls are disabled')
    expect(result.writtenFiles).toEqual([])
    expect(result.agentMessages.some(message => message.role === 'tool')).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
