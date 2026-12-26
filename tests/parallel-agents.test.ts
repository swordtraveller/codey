import { randomUUID } from 'node:crypto'
import { parallelAgentsProgress } from '../src/main/parallel-agents-progress'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { turnDiagnostics } from '../src/shared/turn-diagnostics'
import { runAgentTool } from '../src/main/tools'
import { develop } from '../src/main/agent'
import { createProjectAgentRuntime, parallelAgentTools } from '../src/main/parallel-agents'
import type { SavedAgentProfile } from '../src/shared/agent-profile'
import type { AcceptanceEvaluator, AcceptanceReviewBudget } from '../src/core/acceptance-review'
import { TaskRunJournal } from '../src/main/task-run-journal'
import { turnTokenUsage } from '../src/shared/conversation-turn'
import type { TaskRunEvent } from '../src/shared/task-run'
import { defaultContextManagementConfig, defaultModelConfig, type Project, type RuntimeModelConfig } from '../src/shared/types'
import { initializeGitRepository, runGit } from './helpers'

vi.setConfig({ testTimeout: 30_000 })
vi.mock('electron', () => ({ app: { isPackaged: true, getPath: () => '.agent_tmp/test-logs/parallel' } }))
vi.mock('../src/main/context-worker-client', async (importOriginal) => {
  const { ContextWorkerClient } = await importOriginal<typeof import('../src/main/context-worker-client')>()
  const { createSourceContextWorker } = await import('./helpers/context-worker')
  return { ContextWorkerClient: class extends ContextWorkerClient {
    constructor() { super(createSourceContextWorker) }
  } }
})

const model = {
  ...defaultModelConfig, id: 'm', modelName: 'model', retriesPerModel: 0,
  chain: [{ modelId: 'm', modelName: 'model', label: 'Model', baseUrl: 'https://model.example/v1', apiKey: 'key' }],
}
const contextConfig = { ...defaultContextManagementConfig, layeredEnabled: true, hotTokenBudget: 64_000 }
const call = (name: string, args: unknown, index = 0) => ({
  index, id: `call-${index}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
})
const batch = (...tasks: string[]) => call('parallel_agents', { tasks })
const coordinator = {
  id: 'coordinator', name: 'Coordinator', instructions: 'Combine source-backed evidence.',
  tools: ['file_read', 'parallel_agents'],
}
const delegate = call('parallel_agents', { tasks: ['investigate'], agent_profile: coordinator })
function reply(delta: object): Response {
  const body = { choices: [{ delta }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } }
  return new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

type RequestBody = {
  messages: { role: string; content: string }[]
  tools: { function: { name: string } }[]
}
const toolNames = (body: RequestBody) => body.tools.map(tool => tool.function.name).sort()
let path: string
let journal: TaskRunJournal
beforeEach(async () => {
  path = await mkdtemp(join(tmpdir(), 'codey-parallel-'))
  journal = await TaskRunJournal.open(join(path, 'events.jsonl'))
  await writeFile(join(path, 'example.ts'), 'const example = 42')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(path, { recursive: true, force: true })
})

const passAcceptance = ({ taskId }: { taskId: string }, budget?: AcceptanceReviewBudget) => {
  budget?.beginRequest()
  budget?.chargeAttempt()
  budget?.reserveTokens(0, 32)?.settle(16)
  return {
    decision: 'pass' as const, rationale: 'The completed agent report satisfies the task.',
    evidence: [{ source: 'task-result' as const, detail: `Task ${taskId} completed with a report.` }], risks: [],
  }
}

function setup(modelRequestsPerRound = 25, tokensPerRound?: number, acceptanceEvaluator: AcceptanceEvaluator<unknown> | null = passAcceptance,
  agentProfiles: SavedAgentProfile[] = [], profileModels: ReadonlyMap<string, RuntimeModelConfig> = new Map()) {
  const project: Project = {
    id: 'project', name: 'Project', archived: false, defaultModelConfigId: null,
    contextConfigOverride: null, commandExecutionDefault: null, agentLimitsDefault: null,
    skillSelection: { enabledIds: [], disabledIds: [] }, knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
    folders: [{ id: 'folder', path }], pythonEnvironmentFolderId: null, conversations: [],
  }
  const limits = { modelRequestsPerRound, toolCallsPerRequest: 8, tokensPerRound }
  const runId = randomUUID()
  const controller = new AbortController()
  const { kernel, parallelAgents } = createProjectAgentRuntime({
    project, conversationId: 'conversation', taskId: 'task', runId, model, limits, contextConfig,
    acceptanceEvaluator: acceptanceEvaluator ?? undefined, agentProfiles, profileModels, signal: controller.signal, onEvent: async payload => { await journal.append('run', payload) },
  })
  const execute = vi.fn(async () => undefined)
  const run = (onProgress?: Parameters<typeof develop>[5], onCheckpoint?: NonNullable<Parameters<typeof develop>[7]>['onCheckpoint']) => develop(project, model, contextConfig, limits,
    [{ id: 'user', role: 'user', content: 'parent-only' }], onProgress, undefined, {
      onCheckpoint,
      agent: kernel.root, parallelAgents, conversationId: 'conversation', hotLongTermContent: 'private-memory',
      mcpProvider: { tools: [], instructions: 'private-instructions', execute },
      onRunEvent: async payload => { await journal.append('run', { ...payload, agentId: kernel.root.agentId }) },
    })
  return { kernel, parallelAgents, controller, run, execute, project, runId }
}

async function commitBaseline() {
  await writeFile(join(path, '.gitignore'), 'events.jsonl\n')
  initializeGitRepository(path)
  runGit(path, 'add', 'example.ts', '.gitignore')
  runGit(path, 'commit', '-m', 'test baseline')
}

describe('Parallel agents', () => {
  it.each([true, false])('registers a pending snapshot before the first visible card (stream=%s)', async (streaming) => {
    const { kernel, run, runId } = setup()
    const message = { tool_calls: [batch('early task')] }
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      if (!body.messages.some(m => m.content === 'parent-only')) return reply({ content: 'child report' })
      if (body.messages.some(m => m.role === 'tool')) return reply({ content: 'combined' })
      return streaming ? reply(message) : Response.json({ choices: [{ message }] })
    }))
    let checked = false
    const result = await run(update => {
      const blocks = update.type === 'replace-stream' ? update.blocks : update.type === 'commit-stream' ?
        update.items.flatMap(item => item.type === 'block' ? [item.block] : []) : []
      if (!checked && blocks.some(block => block.type === 'function_call')) {
        expect(parallelAgentsProgress.get(runId, 'call-0')).toMatchObject({ finished: false, agents: [{ task: 'early task', state: 'pending' }] })
        expect(kernel.snapshots()).toHaveLength(1)
        checked = true
      }
    })
    expect(checked).toBe(true)
    expect(result.error).toBeUndefined()
    expect(parallelAgentsProgress.get(runId, 'call-0')?.finished).toBe(true)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('terminates an early snapshot if cancelled at the checkpoint before tool execution', async () => {
    const { kernel, controller, run, runId } = setup()
    const fetchMock = vi.fn(async () => reply({ tool_calls: [batch('never started')] }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await run(undefined, async messages => {
      if (messages.some(message => message.toolCalls?.length)) {
        expect(parallelAgentsProgress.get(runId, 'call-0')?.agents[0].state).toBe('pending')
        controller.abort()
      }
    })
    expect(result.stopped).toBe(true)
    expect(kernel.snapshots()).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(parallelAgentsProgress.get(runId, 'call-0')).toMatchObject({ finished: true, agents: [{ state: 'parent_terminated' }] })
  })

  it('counts only executed batches after malformed JSON and supports provider-reused call IDs', async () => {
    const { kernel, parallelAgents, runId } = setup(15)
    vi.stubGlobal('fetch', vi.fn(async () => reply({ content: 'done' })))
    const malformed = batch('bad')
    malformed.function.arguments = '{"tasks":["unescaped "quote""]}'
    parallelAgents.prepare(malformed)
    expect(parallelAgentsProgress.get(runId, malformed.id)).toBeUndefined()
    await expect(parallelAgents.execute(malformed)).rejects.toThrow('escape quotes')
    expect(kernel.snapshots()).toHaveLength(1)
    const first = JSON.parse(await parallelAgents.execute(batch('first')))
    expect(first.execution).toEqual({ batch: 1, concurrentTasks: 1, previousTasks: 0 })
    const original = parallelAgentsProgress.get(runId, 'call-0')!
    const secondCall = batch('second', 'third')
    parallelAgents.prepare(secondCall)
    expect(parallelAgentsProgress.get(runId, 'call-0')).toMatchObject({ finished: false, agents: [{ task: 'second', state: 'pending' }, { task: 'third', state: 'pending' }] })
    const second = JSON.parse(await parallelAgents.execute(secondCall))
    expect(second.execution).toEqual({ batch: 2, concurrentTasks: 2, previousTasks: 1 })
    expect(original.agents).toHaveLength(1)
    expect(original.agents[0].report).toBe('done')
    expect(parallelAgentsProgress.get(runId, 'call-0')?.agents.every(agent => agent.state === 'completed')).toBe(true)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('persists complete reports, follows Unicode-safe cursors and exports a run-scoped timeline', async () => {
    const { kernel, run, parallelAgents } = setup(10, 150_000)
    const report = 'a'.repeat(2399) + '🧪' + 'b'.repeat(5500) + 'final evidence'
    const agentId = kernel.root.agentId
    await journal.append('run', { type: 'run-started', agentId, taskId: 'task', userMessageId: 'user', tokenLimit: 150_000 })
    const bodies: RequestBody[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      bodies.push(body)
      const tools = body.messages.filter(m => m.role === 'tool')
      if (body.messages.some(m => m.content === 'review')) return reply({ content: report })
      if (!tools.length) return reply({ tool_calls: [batch('review')] })
      const item = tools.length === 1 ? JSON.parse(tools[0].content).results[0] : JSON.parse(tools.at(-1)!.content)
      if (!item.truncated) return reply({ content: 'combined' })
      return reply({ tool_calls: [{ ...call('read_agent_report', { report_id: item.reportId, offset: item.next_offset }), id: `call-${tools.length}` }] })
    }))
    const result = await run()
    expect(result.error).toBeUndefined()
    expect(toolNames(bodies[1])).not.toContain('read_agent_report')
    expect(toolNames(bodies[2])).toContain('read_agent_report')
    const tools = result.agentMessages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content!))
    expect(tools).toHaveLength(3)
    const preview = tools[0].results[0]
    expect(preview).toMatchObject({ state: 'completed', truncated: true, next_offset: 2399 })
    expect(typeof preview.reportId).toBe('string')
    expect(preview.report + tools[1].report + tools[2].report).toBe(report)
    expect(tools[2].next_offset).toBeNull()
    for (const offset of [2400, -1, 1.5, report.length]) {
      await expect(parallelAgents.execute(call('read_agent_report', { agent_id: preview.agentId, offset }))).rejects.toThrow('Invalid')
    }
    const other = setup()
    await expect(other.parallelAgents.execute(call('read_agent_report', { agent_id: preview.agentId, offset: 0 }))).rejects.toThrow('Invalid')
    other.kernel.cancel(other.kernel.root.agentId)
    await journal.append('run', { type: 'run-finished', status: 'normal', agentId })
    const saved = (await TaskRunJournal.open(join(path, 'events.jsonl'))).all()
    const info = turnDiagnostics(saved, 'run')!
    expect(info.reports).toContain(report)
    expect(info.header).toContain('# turn.max_concurrent_children: 1')
    expect(info.rootTools.map(t => t.id)).toEqual(['call-0', 'call-1', 'call-2'])
    expect(info.rootTools[0].at).toBe(saved.find(e => e.type === 'tool-call')!.at)
    expect(info.header.join(' ')).toContain('"remaining":149950')
    expect(kernel.tokensRemaining()).toBe(149934)
    kernel.finish(agentId, 'completed')
  })

  it('does not label provider-limited text as a completed report or lose the partial text', async () => {
    const { kernel, parallelAgents } = setup()
    const chunk = { choices: [{ delta: { content: 'unfinished' }, finish_reason: 'length' }] }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } })))
    const output = JSON.parse(await parallelAgents.execute(batch('review')))
    expect(output.success).toBe(false)
    expect(output.results[0]).toMatchObject({ state: 'failed', report: 'unfinished', error: expect.stringContaining('incomplete') })
    expect(journal.all().at(-1)).toMatchObject({ type: 'task', state: 'failed', report: 'unfinished' })
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('does not spend an unknown reservation twice on compatibility retries', async () => {
    const { kernel, run } = setup(6, 10_000)
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(
      { error: { message: 'stream_options not supported' } }, { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await run()
    expect(result.error).toContain('token budget exhausted')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.max_tokens).toBeGreaterThan(0)
    expect(body.max_tokens).toBeLessThan(10_000)
    const calls = journal.all().filter(event => event.type === 'model-call')
    expect(calls.map(event => event.phase)).toEqual(['started', 'failed'])
    expect(kernel.tokensRemaining()).toBe(10_000 - calls[0].reservedTokens!)
    expect(kernel.root.snapshot().state).toBe('budget_exhausted')
  })

  it('keeps provider-limited text visible but never executes an incomplete tool batch', async () => {
    const { kernel, run } = setup()
    const message = { content: 'partial summary', tool_calls: [batch('unfinished task')] }
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ choices: [{ message, finish_reason: 'length' }] }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await run()
    expect(result.incompleteOutput).toBe(true)
    expect(result.timeline).toEqual([{ type: 'block', block: { type: 'content', content: 'partial summary' } }])
    expect(result.agentMessages.at(-1)).toMatchObject({ role: 'assistant', content: 'partial summary' })
    expect(result.agentMessages.at(-1)?.toolCalls).toBeUndefined()
    expect(kernel.snapshots()).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('max_tokens')
    kernel.finish(kernel.root.agentId, 'failed')
  })

  it('finishes a streamed snapshot when the provider truncates its tool call before execution', async () => {
    const { kernel, run, runId } = setup()
    const chunk = { choices: [{ delta: { tool_calls: [batch('discarded task')] }, finish_reason: 'length' }] }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } })))
    let visible = false
    const result = await run(update => {
      if (update.type === 'replace-stream' && update.blocks.some(block => block.type === 'function_call')) {
        expect(parallelAgentsProgress.get(runId, 'call-0')?.finished).toBe(false)
        visible = true
      }
    })
    expect(visible).toBe(true)
    expect(result.incompleteOutput).toBe(true)
    expect(kernel.snapshots()).toHaveLength(1)
    expect(parallelAgentsProgress.get(runId, 'call-0')).toMatchObject({ finished: true, agents: [{ state: 'failed' }] })
    kernel.finish(kernel.root.agentId, 'failed')
  })

  it('rejects unaffordable requests before the provider is called', async () => {
    const { kernel, run } = setup(5, 100)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect((await run()).error).toContain('token budget exhausted')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(kernel.root.snapshot().state).toBe('budget_exhausted')
  })

  it('collapses generated trees without denying explicit access or hiding source files', async () => {
    const { project, kernel } = setup()
    await mkdir(join(path, 'build'))
    await writeFile(join(path, 'build', 'output.txt'), 'generated')
    const tree = async (dir: string) => runAgentTool(project, call('project_tree', { folder_id: 'folder', path: dir, max_depth: 3 }), [])
    const root = await tree('.')
    expect(root).toContain('example.ts')
    expect(root).toContain('not expanded')
    expect(root).not.toContain('output.txt')
    expect(await tree('build')).toContain('output.txt')
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('advertises only the concurrency supported by both remaining budgets', () => {
    expect(parallelAgentTools(7)[0].function.parameters.properties.workspace_mode.enum).toEqual(['read-only'])
    expect(parallelAgentTools(8)[0].function.parameters.properties.workspace_mode.enum).toContain('isolated')
    expect(parallelAgentTools(25, 6, false)[0].function.parameters.properties.workspace_mode.enum).toEqual(['read-only'])
    expect(parallelAgentTools(2)).toEqual([])
    expect(parallelAgentTools(10, 0)).toEqual([])
    for (const [requests, children, max] of [[6, 6, 0], [7, 6, 1], [13, 6, 2], [19, 6, 3], [60, 1, 1]]) {
      const tools = parallelAgentTools(requests, children)
      if (max === 0) expect(tools).toEqual([])
      else expect(tools[0].function.parameters.properties.tasks.maxItems).toBe(max)
    }
  })

  it('advertises delegation only when a reviewed leaf and a parent revision both fit', () => {
    const grants = (requests: number, children: number) =>
      parallelAgentTools(requests, children)[0].function.parameters.properties.agent_profile.properties.tools.items.enum
    expect(grants(9, 6)).not.toContain('parallel_agents')
    expect(grants(10, 2)).not.toContain('parallel_agents')
    expect(grants(10, 3)).toContain('parallel_agents')
  })

  it('reserves a parent tool request for applying an isolated result before the final response', async () => {
    const { kernel, parallelAgents } = setup(7)
    await expect(parallelAgents.execute(call('parallel_agents', { tasks: ['Edit'], workspace_mode: 'isolated' }))).rejects.toThrow('Only 0 child agents')
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('overlaps real child loops, isolates histories and returns ordered reports with one parent request reserved', async () => {
    const { kernel, run, execute, runId } = setup(14)
    const requests: RequestBody[] = []
    const waiting = new Map<string, (response: Response) => void>()
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      requests.push(body)
      const task = body.messages.find(m => m.role === 'user')!.content
      const tool = body.messages.find(m => m.role === 'tool')
      if (task === 'parent-only') return tool ? reply({ content: 'combined' }) : reply({ tool_calls: [batch('first', 'second')] })
      if (!tool) return new Promise<Response>(resolve => { waiting.set(task, resolve) })
      return reply({ content: `report-${task}` })
    }))
    const pending = run()
    // Neither child can finish until both are in flight. Complete them in reverse order.
    await vi.waitFor(() => expect(waiting.size).toBe(2), { timeout: 15_000 })
    const snapshot = parallelAgentsProgress.get(runId, 'call-0')!
    expect(snapshot).toMatchObject({ finished: false, agents: [{ state: 'running' }, { state: 'running' }] })
    const read = () => reply({ tool_calls: [call('file_read', { folder_id: 'folder', path: 'example.ts' })] })
    waiting.get('second')!(read())
    // Runtime completion precedes the asynchronous agent-finished progress event.
    await vi.waitFor(() => {
      expect(kernel.snapshots()[2].state).toBe('completed')
      expect(snapshot).toMatchObject({ finished: false, agents: [{ state: 'running' }, { state: 'completed', report: 'report-second' }] })
    }, { timeout: 5_000 })
    waiting.get('first')!(read())
    const result = await pending
    expect(result.error).toBeUndefined()
    expect(result.agentMessages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    const output = JSON.parse(result.agentMessages[2].content!)
    expect(output.success).toBe(true)
    expect(output.execution).toEqual({ batch: 1, concurrentTasks: 2, previousTasks: 0 })
    expect(snapshot).toMatchObject({ finished: true, agents: [{ state: 'completed', report: 'report-first' }, { state: 'completed', report: 'report-second' }] })
    expect(output.results.map((r: { report: string }) => r.report)).toEqual(['report-first', 'report-second'])
    expect(result.agentMessages.at(-1)?.content).toBe('combined')
    expect(JSON.stringify(result.agentMessages)).not.toContain('const example')
    expect(execute).not.toHaveBeenCalled()
    expect(toolNames(requests[0])).toContain('parallel_agents')
    expect(toolNames(requests.at(-1)!)).not.toContain('parallel_agents')
    expect(requests.at(-1)!.messages.at(-1)?.content).not.toContain('LAST MODEL REQUEST')
    for (const request of requests.slice(1, -1)) {
      expect(toolNames(request)).toEqual(['directory_list', 'file_read', 'project_search_text', 'project_tree'])
      expect(JSON.stringify(request)).not.toMatch(/parent-only|private-memory|private-instructions/)
      expect(request.messages.filter(m => m.role === 'user')).toHaveLength(1)
    }
    expect(requests.filter(r => r.messages.some(m => m.content === 'const example = 42'))).toHaveLength(2)
    expect(kernel.remaining()).toMatchObject({ requests: 6, attempts: 20, toolCalls: 109, children: 4 })
    const events = (await TaskRunJournal.open(join(path, 'events.jsonl'))).all()
    const states = events.filter(event => event.type === 'subagent')
    expect(states.map(e => [e.index, e.state])).toEqual([[0, 'running'], [1, 'running'], [1, 'completed'], [0, 'completed']])
    expect(states.every(e => e.parentAgentId === kernel.root.agentId && e.toolCallId === 'call-0')).toBe(true)
    expect(new Set(events.filter(e => e.type === 'model-call').map(e => e.agentId)).size).toBe(3)
    expect(turnTokenUsage(events, 'run')).toEqual({ totalTokens: 60, partial: false })
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it.each([false, true])('finalizes isolated worktrees and saved cards across a full turn (cancel=%s)', async cancel => {
    await commitBaseline()
    const { kernel, controller, run, runId } = setup()
    const parentTools: string[][] = []
    let cleanBeforeApply = false
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      const tools = body.messages.filter(message => message.role === 'tool')
      if (!body.messages.some(message => message.content === 'parent-only')) {
        if (tools.length) return reply({ content: 'Implemented the new file.' })
        const name = body.messages.some(m => m.content === 'left.ts') ? 'left.ts' : 'right.ts'
        return reply({ tool_calls: [call('file_write', { folder_id: 'folder', path: name, content: name })] })
      }
      parentTools.push(toolNames(body))
      if (!tools.length) return reply({ tool_calls: [call('parallel_agents', {
        tasks: ['left.ts', 'right.ts'], workspace_mode: 'isolated',
      })] })
      if (tools.length === 1) {
        cleanBeforeApply = !runGit(path, 'status', '--porcelain').trim()
        const workspace = JSON.parse(tools[0].content).results[0].workspace
        return reply({ tool_calls: [call('read_agent_workspace', { workspace_id: workspace.workspaceId, action: 'apply' }, 1)] })
      }
      return reply({ content: 'Done.' })
    }))
    const result = await run(undefined, async messages => {
      if (cancel && messages.some(m => m.role === 'tool' && m.content?.includes('workspaceId'))) controller.abort()
    })
    expect(result.error).toBeUndefined()
    expect(Boolean(result.stopped)).toBe(cancel)
    expect(result.writtenFiles).toEqual(cancel ? [] : [join(path, 'left.ts')])
    if (!cancel) {
      expect(parentTools[1]).toContain('read_agent_workspace')
      expect(cleanBeforeApply).toBe(true)
      expect(await readFile(join(path, 'left.ts'), 'utf8')).toBe('left.ts')
    } else expect(runGit(path, 'status', '--porcelain').trim()).toBe('')
    await expect(readFile(join(path, 'right.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(runGit(path, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
    const states = [cancel ? 'discarded' : 'applied', 'discarded']
    expect(parallelAgentsProgress.get(runId, 'call-0')?.agents.map(agent => agent.workspaceStatus)).toEqual(states)
    const [saved] = result.timeline.flatMap(item => item.type === 'block' && item.block.type === 'function_call' &&
      item.block.name === 'parallel_agents' ? [JSON.parse(item.block.result!)] : [])
    expect(saved.results).toMatchObject(states.map(status => ({ workspace: { status, diff: expect.stringContaining('.ts') } })))
    const original = result.agentMessages.find(m => m.role === 'tool')!
    expect(JSON.parse(original.content!).results[0].workspace.status).toBe('active')
    if (!cancel) kernel.finish(kernel.root.agentId, 'completed')
  })

  it('gives isolated children write access only inside their own worktree', async () => {
    const { kernel, parallelAgents } = setup()
    await commitBaseline()
    const requests: RequestBody[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      requests.push(body)
      const toolMessages = body.messages.filter(message => message.role === 'tool')
      if (!toolMessages.length) {
        return reply({ tool_calls: [call('file_write', { folder_id: 'folder', path: 'generated.ts', content: 'export const generated = true\\n' })] })
      }
      return reply({ content: 'Implemented the requested file.' })
    }))

    const output = JSON.parse(await parallelAgents.execute(call('parallel_agents', {
      tasks: ['Create generated.ts'], workspace_mode: 'isolated',
    })))
    expect(output.success).toBe(true)
    expect(output.workspace_mode).toBe('isolated')
    expect(output.results[0].workspace).toMatchObject({ status: 'active', changedFiles: ['generated.ts'] })
    await expect(readFile(join(path, 'generated.ts'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(toolNames(requests[0])).toEqual(expect.arrayContaining(['file_write', 'file_patch', 'file_read', 'directory_list', 'project_search_text', 'project_tree']))
    expect(toolNames(requests[0])).not.toContain('command_run')

    const workspaceId = output.results[0].workspace.workspaceId
    const applied = JSON.parse(await parallelAgents.execute(call('read_agent_workspace', { workspace_id: workspaceId, action: 'apply' })))
    expect(applied.status).toBe('applied')
    expect(await readFile(join(path, 'generated.ts'), 'utf8')).toBe('export const generated = true\\n')
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('rejects fabricated mutation, command and nested delegation calls, preserving a successful sibling on failure', async () => {
    const { kernel, parallelAgents } = setup()
    const denials: string[] = []
    const fetchMock = vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      if (body.messages.some(m => m.content === 'broken')) return new Response('offline', { status: 503 })
      const tools = body.messages.filter(m => m.role === 'tool')
      if (tools.length) {
        denials.push(...tools.map(m => m.content))
        return reply({ content: 'safe report' })
      }
      return reply({ tool_calls: [
        call('file_write', { folder_id: 'folder', path: 'example.ts', content: 'changed' }),
        call('command_run', {}, 1), call('parallel_agents', { tasks: ['nested'] }, 2), call('todo', {}, 3),
      ] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = JSON.parse(await parallelAgents.execute(batch('broken', 'review')))
    expect(result.success).toBe(false)
    expect(result.results[0]).toMatchObject({ index: 0, state: 'failed' })
    expect(result.results[1]).toMatchObject({ index: 1, state: 'completed', report: 'safe report' })
    expect(denials).toHaveLength(4)
    expect(denials.every(text => text.includes('Tool not permitted'))).toBe(true)
    expect(await readFile(join(path, 'example.ts'), 'utf8')).toBe('const example = 42')
    expect(kernel.snapshots()).toHaveLength(3)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('rejects malformed or over-budget batches atomically and never reuses a child slot', async () => {
    const { kernel, parallelAgents } = setup(25)
    const fetchMock = vi.fn(async () => reply({ content: 'done' }))
    vi.stubGlobal('fetch', fetchMock)
    for (const invalid of [batch(), batch('ok', ' '), batch('x'.repeat(2001)), batch('a', 'b', 'c', 'd'),
      call('parallel_agents', { tasks: ['a'], tools: ['file_write'] })]) {
      await expect(parallelAgents.execute(invalid)).rejects.toThrow('Expected only tasks')
    }
    expect(kernel.snapshots()).toHaveLength(1)
    await expect(parallelAgents.execute(call('parallel_agents', {
      tasks: ['read-only task'],
      agent_profile: { id: 'unsafe', name: 'Unsafe', instructions: 'Try to run commands.', tools: ['command_run'] },
    }))).rejects.toThrow('agent_profile must have')
    const first = parallelAgents.execute(batch('a', 'b', 'c'))
    await expect(parallelAgents.execute(batch('extra'))).rejects.toThrow('Only 0')
    await first
    await parallelAgents.execute(batch('d', 'e', 'f'))
    await expect(parallelAgents.execute(batch('extra'))).rejects.toThrow('Only 0')
    expect(kernel.remaining().children).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(6)
    kernel.finish(kernel.root.agentId, 'completed')
    const small = setup(6)
    await expect(small.parallelAgents.execute(batch('a', 'b'))).rejects.toThrow('Only 0')
    expect(small.kernel.snapshots()).toHaveLength(1)
    small.kernel.cancel(small.kernel.root.agentId)
  })

  it('runs the model acceptance reviewer through the shared request, attempt and token budget', async () => {
    const { kernel, parallelAgents } = setup(8, 150_000, null)
    const bodies: RequestBody[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      bodies.push(body)
      if (body.messages.some(message => message.role === 'system' && message.content.includes('task acceptance reviewer'))) {
        return reply({ content: JSON.stringify({
          decision: 'pass', rationale: 'The report satisfies the requested task.',
          evidence: [{ source: 'task-result', detail: 'The completed agent report directly addresses the task.' }], risks: [],
        }) })
      }
      return reply({ content: 'Completed report with implementation evidence.' })
    }))

    const result = JSON.parse(await parallelAgents.execute(batch('Review the endpoint implementation')))
    expect(result.success).toBe(true)
    const reviewRequest = bodies.find(body => body.messages.some(message => message.role === 'system' && message.content.includes('task acceptance reviewer')))
    expect(reviewRequest).toBeDefined()
    expect(JSON.parse(reviewRequest!.messages.at(-1)!.content)).toMatchObject({
      goal: 'Review the endpoint implementation', state: 'completed',
      result: { report: 'Completed report with implementation evidence.' },
    })
    const reopened = await TaskRunJournal.open(join(path, 'events.jsonl'))
    const reviewEvents = reopened.all().filter((event): event is Extract<TaskRunEvent, { type: 'model-call' }> =>
      event.type === 'model-call' && event.purpose === 'acceptance')
    expect(reviewEvents.map(event => event.phase)).toEqual(['started', 'finished'])
    expect(reviewEvents[0]).toMatchObject({ agentId: expect.any(String), reservedTokens: expect.any(Number) })
    expect(reviewEvents[0].reservedTokens).toBeGreaterThan(768)
    expect(kernel.remaining()).toMatchObject({ requests: 6, attempts: 14 })
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('feeds revision guidance into a fresh child run and returns its final artifact', async () => {
    let reviews = 0
    const reviseOnce = ({ taskId }: { taskId: string }, budget?: AcceptanceReviewBudget) => {
      budget?.beginRequest()
      budget?.chargeAttempt()
      budget?.reserveTokens(0, 32)?.settle(16)
      reviews += 1
      return reviews === 1
        ? { decision: 'revise' as const, rationale: 'A verification step is missing.',
          evidence: [{ source: 'task-result' as const, detail: 'The first report omits a verification step.' }],
          risks: [], feedback: 'Add the verification step and report its result.' }
        : { decision: 'pass' as const, rationale: 'The revised report includes verification.',
          evidence: [{ source: 'task-result' as const, detail: `Revised task ${taskId} includes the check.` }], risks: [] }
    }
    const { kernel, parallelAgents } = setup(12, undefined, reviseOnce)
    const childBodies: RequestBody[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      childBodies.push(body)
      const revised = body.messages.some(message => message.content.includes('Acceptance reviewer feedback for this revision'))
      return reply({ content: revised ? 'Final implementation report with verification.' : 'Initial implementation report.' })
    }))

    const result = JSON.parse(await parallelAgents.execute(batch('Implement and verify the endpoint')))
    expect(result.success).toBe(true)
    expect(reviews).toBe(2)
    expect(childBodies).toHaveLength(2)
    expect(childBodies[1].messages.some(message => message.content.includes('Add the verification step and report its result.'))).toBe(true)
    expect(result.results[0]).toMatchObject({ state: 'completed', report: 'Final implementation report with verification.', acceptanceReview: { decision: 'pass' } })
    const artifacts = journal.all().filter((event): event is Extract<TaskRunEvent, { type: 'artifact' }> =>
      event.type === 'artifact' && event.taskId === 'task-call-0-0')
    expect(artifacts).toHaveLength(2)
    expect(result.results[0].artifactId).toBe(artifacts.at(-1)?.artifactId)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('applies bounded specialist instructions and a narrowed tool grant to every child', async () => {
    const { kernel, parallelAgents } = setup()
    const bodies: RequestBody[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      return reply({ content: 'Source-backed specialist report.' })
    }))

    const output = JSON.parse(await parallelAgents.execute(call('parallel_agents', {
      tasks: ['Inspect the parser', 'Inspect the tests'],
      agent_profile: {
        id: 'source-review', name: 'Source reviewer', instructions: 'Use only evidence found in source files.',
        tools: ['file_read'],
      },
    })))

    expect(output.success).toBe(true)
    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(body.messages.find(message => message.role === 'system')?.content).toContain('Source reviewer')
      expect(body.messages.find(message => message.role === 'system')?.content).toContain('Use only evidence found in source files.')
      expect(toolNames(body)).toEqual(['file_read'])
    }
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('routes a saved role through its bound model while retaining the shared request budget', async () => {
    const boundModel = { ...model, id: 'special-model', modelName: 'special-model', chain: [{ ...model.chain[0]!, modelId: 'special-model', modelName: 'special-model' }] }
    const profile: SavedAgentProfile = { id: 'specialist', name: 'Specialist', instructions: 'Inspect source evidence.', tools: ['file_read'], mode: 'read-only', modelTargetId: 'special-target' }
    const { kernel, parallelAgents } = setup(7, undefined, passAcceptance, [profile], new Map([['special-target', boundModel]]))
    const requests: Array<{ url: string; model: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (url, init) => { requests.push({ url: String(url), model: JSON.parse(init.body).model }); return reply({ content: 'Bound-model report.' }) }))
    const output = JSON.parse(await parallelAgents.execute(call('parallel_agents', { tasks: ['inspect'], agent_profile_id: profile.id })))
    expect(output.success).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests.every(request => request.model === 'special-model')).toBe(true)
    expect(kernel.remaining()).toMatchObject({ requests: 5 })
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('delegates one read-only level and keeps the root card and journal ancestry intact across reused call IDs', async () => {
    const { kernel, run, runId } = setup(25, 500_000)
    const bodies: RequestBody[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      const body: RequestBody = JSON.parse(init.body)
      bodies.push(body)
      const task = body.messages.find(m => m.role === 'user')!.content
      const tool = body.messages.some(m => m.role === 'tool')
      if (task === 'parent-only') return tool ? reply({ content: 'combined' }) : reply({ tool_calls: [delegate] })
      if (task === 'investigate') return tool ? reply({ content: 'verified summary' }) : reply({ tool_calls: [batch('leaf')] })
      return tool ? reply({ content: 'leaf evidence' }) : reply({ tool_calls: [batch('too deep')] })
    }))
    const result = await run()
    expect(result.error).toBeUndefined()
    expect(bodies).toHaveLength(6)
    expect(toolNames(bodies[1])).toEqual(['file_read', 'parallel_agents'])
    expect(toolNames(bodies[2])).toEqual(['file_read'])
    expect(toolNames(bodies[4])).toEqual(['file_read'])
    expect(bodies[4].messages.find(m => m.role === 'tool')?.content).toContain('leaf evidence')
    expect(bodies[5].messages.find(m => m.role === 'tool')?.content).toContain('verified summary')
    const snapshots = kernel.snapshots()
    expect(snapshots.map(agent => agent.depthRemaining)).toEqual([2, 1, 0])
    expect(snapshots[2].parentAgentId).toBe(snapshots[1].agentId)
    expect(kernel.remaining()).toMatchObject({ requests: 17, children: 4 })
    expect(kernel.tokensRemaining()).toBe(500_000 - 6 * 10 - 2 * 16)
    expect(parallelAgentsProgress.get(runId, 'call-0')).toMatchObject({ finished: true,
      agents: [{ task: 'investigate', agentId: snapshots[1].agentId, state: 'completed', report: 'verified summary' }] })
    const starts = journal.all().filter(e => e.type === 'subagent').filter(e => e.state === 'running')
    expect(starts.map(e => e.parentAgentId)).toEqual([kernel.root.agentId, snapshots[1].agentId])
    expect(starts[1].taskId).not.toBe(starts[0].taskId)
    expect(journal.all().filter(e => e.type === 'task' && e.taskId === starts[1].taskId))
      .toContainEqual(expect.objectContaining({ parentTaskId: starts[0].taskId, state: 'completed' }))
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('infers saved profile workspace mode, but rejects an explicit mode mismatch', async () => {
    const profile: SavedAgentProfile = { id: 'isolated-profile', name: 'Isolated', instructions: 'Edit only task files.', tools: ['file_read'], mode: 'isolated' }
    const { kernel, parallelAgents } = setup(8, undefined, passAcceptance, [profile])
    await commitBaseline()
    vi.stubGlobal('fetch', vi.fn(async () => reply({ content: 'Done.' })))
    const output = JSON.parse(await parallelAgents.execute(call('parallel_agents', { tasks: ['inspect'], agent_profile_id: profile.id })))
    expect(output.workspace_mode).toBe('isolated')
    expect(output.agent_profile_name).toBe('Isolated')
    await parallelAgents.cleanup([], [])
    await expect(parallelAgents.execute(call('parallel_agents', { tasks: ['inspect'], agent_profile_id: profile.id, workspace_mode: 'read-only' })))
      .rejects.toThrow('mode does not match')
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('refuses delegation before spawning when the branch is unaffordable or writable', async () => {
    const { kernel, parallelAgents } = setup(9)
    const before = kernel.remaining()
    await expect(parallelAgents.execute(delegate)).rejects.toThrow('Insufficient request or agent budget')
    await expect(parallelAgents.execute(call('parallel_agents', {
      tasks: ['edit'], workspace_mode: 'isolated', agent_profile: coordinator,
    }))).rejects.toThrow('agent_profile')
    expect(kernel.remaining()).toEqual(before)
    expect(kernel.snapshots()).toHaveLength(1)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('bounds leaf count and prevents escalation, duplicate delegation and renewed grants on revision', async () => {
    let reviews = 0
    const { kernel, parallelAgents } = setup(10, undefined, (input, budget) => {
      const review = passAcceptance(input, budget)
      return ++reviews === 2 ? { ...review, decision: 'revise', feedback: 'Clarify the evidence.' } : review
    })
    const bodies: RequestBody[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      if (bodies.length === 1) return reply({ tool_calls: [
        call('parallel_agents', { tasks: ['write'], workspace_mode: 'isolated' }),
        call('parallel_agents', { tasks: ['one', 'two'] }, 1),
        call('parallel_agents', { tasks: ['leaf'] }, 2),
        call('parallel_agents', { tasks: ['duplicate'] }, 3),
      ] })
      return reply({ content: 'Report ' + bodies.length })
    }))
    const output = JSON.parse(await parallelAgents.execute(delegate))
    expect(output.success).toBe(true)
    expect(output.results[0].report).toBe('Report 4')
    expect(bodies[1].messages.find(m => m.role === 'user')?.content).toBe('leaf')
    const results = bodies[2].messages.filter(m => m.role === 'tool').map(m => m.content)
    expect(results[0]).toContain('only tasks')
    expect(results[1]).toContain('Only 1 child')
    expect(results[2]).toContain('Report 2')
    expect(results[3]).toContain('already used')
    expect(toolNames(bodies[3])).toEqual(['file_read'])
    expect(kernel.snapshots().map(agent => agent.depthRemaining)).toEqual([2, 1, 0, 1])
    expect(kernel.remaining()).toMatchObject({ requests: 3, children: 3 })
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('drains both delegation levels before the cancelled root tool ends', async () => {
    const { kernel, controller, run } = setup()
    const fetchMock = vi.fn().mockResolvedValueOnce(reply({ tool_calls: [delegate] }))
      .mockResolvedValueOnce(reply({ tool_calls: [batch('leaf')] }))
      .mockImplementation(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    const pending = run()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { timeout: 15_000 })
    controller.abort()
    expect((await pending).stopped).toBe(true)
    const agents = kernel.snapshots()
    expect(agents.map(s => s.state)).toEqual(['cancelled', 'parent_terminated', 'parent_terminated'])
    expect(journal.all().filter(e => e.type === 'subagent').filter(e => e.state === 'parent_terminated')
      .map(e => e.agentId)).toEqual([agents[2].agentId, agents[1].agentId])
    expect(journal.all().at(-1)).toMatchObject({ type: 'tool-call', phase: 'finished', cancelled: true, agentId: kernel.root.agentId })
  })

  it('preserves reports when acceptance evaluation fails and surfaces human review', async () => {
    const { kernel } = setup()
    const batchResult = await kernel.orchestrator.runBatch({
      toolCallId: 'acceptance-error', parentAgentId: kernel.root.agentId, parentTaskId: 'task',
      tasks: ['Review completed output'], taskIds: ['task-review-error'], timeoutMs: 10_000, metadata: undefined,
      acceptance: { maxRevisionAttempts: 1, evaluate: () => { throw new Error('review unavailable') } },
      execute: () => Promise.resolve({ value: { report: 'Completed report.' } }),
    })
    expect(batchResult.results[0]).toMatchObject({
      state: 'failed', attempts: 1, value: { value: { report: 'Completed report.' }, acceptanceReview: { decision: 'human_review', rationale: expect.stringContaining('review unavailable') } },
    })
    expect(journal.all().filter(event => event.type === 'subagent').at(-1)).toMatchObject({
      type: 'subagent', state: 'failed', report: 'Completed report.',
      error: expect.stringContaining('review unavailable'),
    })
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('drains child cancellations before recording the parent tool end even if fetch ignores cancellation', async () => {
    const { kernel, controller, run } = setup()
    const fetchMock = vi.fn().mockResolvedValueOnce(reply({ tool_calls: [batch('a', 'b')] }))
      .mockImplementation(() => new Promise<Response>(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    const pending = run()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3), { timeout: 15_000 })
    controller.abort()
    const result = await pending
    expect(result.stopped).toBe(true)
    expect(kernel.snapshots().map(s => s.state)).toEqual(['cancelled', 'parent_terminated', 'parent_terminated'])
    expect(journal.all().filter(e => e.type === 'subagent' && e.state === 'parent_terminated')).toHaveLength(2)
    expect(journal.all().at(-1)).toMatchObject({ type: 'tool-call', phase: 'finished', cancelled: true, agentId: kernel.root.agentId })
    expect(result.agentMessages.at(-1)?.content).toBe('Stopped by user before completion')
  })
})
