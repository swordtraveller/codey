import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultContextManagementConfig, defaultModelConfig, type Project } from '../src/shared/types'
import { develop } from '../src/main/agent'
import type { AgentToolFrame, AgentToolProvider } from '../src/main/agent-tool-provider'
import type { ToolCall } from '../src/main/tools'

vi.setConfig({ testTimeout: 30_000 })

vi.mock('electron', () => ({ app: { isPackaged: true, getPath: () => '.agent_tmp/test-logs/computer-use-agent' } }))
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

const project: Project = {
  id: 'project', name: 'Project', archived: false, defaultModelConfigId: null,
  contextConfigOverride: null, commandExecutionDefault: null, agentLimitsDefault: null,
  skillSelection: { enabledIds: [], disabledIds: [] },
  knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
  folders: [{ id: 'folder', path: 'D:/project' }], pythonEnvironmentFolderId: null, conversations: [],
}
const model = {
  ...defaultModelConfig, id: 'model', baseUrl: 'https://model.example/v1', apiKey: 'key', modelName: 'model',
  supportsImageInput: true,
  chain: [{
    modelId: 'model', label: 'model', baseUrl: 'https://model.example/v1', apiKey: 'key', modelName: 'model',
  }], retriesPerModel: 1,
}
const contextConfig = { ...defaultContextManagementConfig, layeredEnabled: true, hotTokenBudget: 64_000 }
const history = [{ id: 'user', role: 'user' as const, content: 'Click the visible button.' }]

function response(delta: object): Response {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function image(id: string) {
  return { id, name: `${id}.png`, mediaType: 'image/png' as const, dataUrl: `data:image/png;base64,${Buffer.from(id).toString('base64')}` }
}

class FakeComputerUseProvider implements AgentToolProvider {
  readonly tools = [{ type: 'function', function: { name: 'computer_click', description: 'click', parameters: { type: 'object' } } }]
  readonly instructions = 'Computer Use is enabled.'
  readonly frames: AgentToolFrame[] = [
    { image: image('first'), title: 'Target', controls: 'Button: Go' },
    { image: image('second'), title: 'Target', controls: 'Button: Done' },
  ]
  prepareCount = 0
  executeCount = 0

  async prepare(): Promise<AgentToolFrame> {
    return this.frames[this.prepareCount++] ?? this.frames.at(-1)!
  }

  async execute(toolCall: ToolCall): Promise<string | undefined> {
    if (toolCall.function.name !== 'computer_click') return undefined
    this.executeCount++
    return JSON.stringify({ success: true, action: { operation: 'click' } })
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('Computer Use agent integration', () => {
  it('attaches the current desktop frame on every model request without persisting it', async () => {
    const requests: Array<{ messages: Array<{ role: string; content: unknown; tool_calls?: unknown }>; tools?: unknown[] }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      requests.push(body)
      if (requests.length === 1) {
        return response({ tool_calls: [{ index: 0, id: 'click-1', type: 'function', function: { name: 'computer_click', arguments: '{}' } }] })
      }
      return response({ content: 'The button was clicked and the new state is visible.' })
    }))
    const provider = new FakeComputerUseProvider()

    const result = await develop(project, model, contextConfig,
      { modelRequestsPerRound: 3, toolCallsPerRequest: 4 }, history, undefined, undefined, {
        conversationId: 'conversation', latestUserMessageId: 'user', computerUseProvider: provider,
      })

    expect(result.error).toBeUndefined()
    expect(provider.prepareCount).toBe(2)
    expect(provider.executeCount).toBe(1)
    expect(requests).toHaveLength(2)
    expect(requests[0].tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'computer_click' }) }),
    ]))
    const firstUser = requests[0].messages.find(message => message.role === 'user')!
    expect(JSON.stringify(firstUser)).toContain(image('first').dataUrl)
    expect(JSON.stringify(firstUser)).toContain('Button: Go')
    const secondUser = requests[1].messages.find(message => message.role === 'user' && JSON.stringify(message).includes(image('second').dataUrl))!
    expect(secondUser).toBeDefined()
    expect(JSON.stringify(secondUser)).toContain('Button: Done')
    expect(requests[1].messages.some(message => message.role === 'tool')).toBe(true)
    expect(JSON.stringify(result.agentMessages)).not.toContain(image('first').dataUrl)
    expect(JSON.stringify(result.agentMessages)).not.toContain(image('second').dataUrl)
    expect(JSON.stringify(result.agentMessages)).not.toContain('Button: Go')
    expect(JSON.stringify(result.agentMessages)).not.toContain('Button: Done')
  })
})
