import { describe, expect, it, vi } from 'vitest'
import {
  createCodeyKernel, runAgentLoop, type AgentEngineOptions, type AgentScope, type ToolOutcome,
} from '../src/core'

// Neither a provider message format nor an Electron host is needed here.
type Options = AgentEngineOptions<string[], string, string>

function createRun(requests = 12) {
  return createCodeyKernel<string>({
    agent: {
      runId: 'run', taskId: 'root', timeoutMs: 30_000, maxDepth: 1,
      tools: 'registered', delegableTools: ['read'],
      budget: { requests, attempts: 12, toolCalls: 8, children: 2 },
    },
    childTools: ['read', 'delegate'], maxConcurrency: 2,
  })
}

function harness(agent: AgentScope) {
  const outcomes: ToolOutcome[] = []
  const batches: string[][] = []
  const checkpoints: string[] = []
  const execute = vi.fn(async (name: string) => ({ content: name }))
  const options: Options = {
    agent, limits: { modelRequestsPerRound: 4, toolCallsPerRequest: 2 },
    context: {
      prepare: async () => outcomes.map(result => result.content),
      appendBatch: (_, calls) => { batches.push(calls) },
      appendResult: (_, result) => { outcomes.push(result) },
    },
    checkpoint: async phase => { checkpoints.push(phase) },
    model: async () => ({ text: 'Done' }),
    tools: { list: () => ['read', 'delegate'], name: name => name, callName: name => name, execute },
  }
  return { options, outcomes, batches, checkpoints, execute }
}

describe('Headless agent execution', () => {
  it('runs a root, two tool-using children and a final synthesis on the same engine and ledger', async () => {
    const kernel = createRun(6)
    const root = harness(kernel.root)
    const visibleTools: string[][] = []
    const finalRequests: boolean[] = []
    root.options.model = async (input, step) => {
      finalRequests.push(step.isFinalRequest)
      return step.requestIndex === 0 ? { calls: ['delegate'] } : { text: `Summary: ${input.join('; ')}` }
    }
    root.options.tools.execute = async call => {
      const batch = await kernel.orchestrator.runBatch({
        parentAgentId: kernel.root.agentId, parentTaskId: 'root', toolCallId: call,
        taskIds: ['a', 'b'], tasks: ['alpha', 'beta'], timeoutMs: 10_000, metadata: undefined,
        execute: async ({ agent, task }) => {
          const child = harness(agent)
          child.options.model = async (input, step) => {
            visibleTools.push(step.tools)
            return input.length ? { text: `Report ${input[0]}` } : { calls: ['read'] }
          }
          child.options.tools.execute = async name => ({ content: `${name}:${task}` })
          const result = await runAgentLoop(child.options)
          return { value: result.text, artifacts: [{ type: 'report', summary: result.text }] }
        },
      })
      return { content: batch.results.map(r => r.value?.value).join(', ') }
    }
    const result = await runAgentLoop(root.options)
    kernel.finish(kernel.root.agentId, 'completed')
    expect(result).toEqual({ status: 'completed', text: 'Summary: Report read:alpha, Report read:beta' })
    expect(visibleTools).toEqual([['read'], ['read'], ['read'], ['read']])
    expect(finalRequests).toEqual([false, true])
    expect(root.checkpoints).toEqual(['before-request', 'before-tools', 'after-tool', 'before-request'])
    expect(kernel.artifacts.forTask('a')[0]?.summary).toBe('Report read:alpha')
    expect(kernel.artifacts.forTask('b')[0]?.summary).toBe('Report read:beta')
    expect(kernel.snapshots().map(s => s.state)).toEqual(['completed', 'completed', 'completed'])
    expect(kernel.remaining()).toMatchObject({ requests: 0, toolCalls: 5, children: 0 })
  })

  it('does not grant an unlocked capability until the next model request', async () => {
    const kernel = createRun()
    const { options, outcomes } = harness(kernel.root)
    const available = ['unlock']
    const ran: string[] = []
    options.tools.list = () => available
    options.tools.execute = async name => {
      ran.push(name)
      if (name === 'unlock') available.push('read')
      return { content: name }
    }
    options.model = async (_, step) => {
      if (!step.requestIndex) return { calls: ['unlock', 'read'] }
      return step.requestIndex === 1 ? { calls: ['read'] } : { text: 'Done' }
    }
    await runAgentLoop(options)
    expect(ran).toEqual(['unlock', 'read'])
    expect(outcomes.map(result => result.status)).toEqual(['ok', 'failed', 'ok'])
    expect(outcomes[1].content).toContain('Tool not permitted')
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('rejects overflow as a unit and also rejects tools on the last shared request', async () => {
    const kernel = createRun(2)
    const { options, outcomes, batches, execute } = harness(kernel.root)
    options.model = async (_, step) => ({ calls: step.isFinalRequest ? ['read'] : ['read', 'read', 'read'] })
    await expect(runAgentLoop(options)).rejects.toThrow('model-request limit')
    expect(batches.map(batch => batch.length)).toEqual([3, 1])
    expect(outcomes.map(o => o.status)).toEqual(Array(4).fill('rejected'))
    expect(execute).not.toHaveBeenCalled()
    expect(kernel.remaining().toolCalls).toBe(8)
    kernel.finish(kernel.root.agentId, 'failed')
  })

  it('retains incomplete text but never records or executes a truncated batch', async () => {
    const kernel = createRun()
    const { options, execute, batches } = harness(kernel.root)
    options.model = async () => ({ text: 'Partial', incomplete: true, calls: ['read'] })
    expect(await runAgentLoop(options)).toEqual({ status: 'incomplete', text: 'Partial' })
    expect(batches).toEqual([])
    expect(execute).not.toHaveBeenCalled()
    kernel.finish(kernel.root.agentId, 'failed')
  })

  it('pairs the entire batch on cancellation and awaits only the started call finalizer', async () => {
    const kernel = createRun()
    const { options, outcomes } = harness(kernel.root)
    options.signal = new AbortController().signal
    options.model = async () => ({ calls: ['read', 'delegate'] })
    const finished: string[] = []
    options.tools.execute = async () => {
      kernel.cancel(kernel.root.agentId)
      return { content: 'late output' }
    }
    options.tools.finished = async (name, outcome) => { await Promise.resolve(); finished.push(`${name}:${outcome.status}`) }
    await expect(runAgentLoop(options)).rejects.toThrow('cancelled')
    expect(finished).toEqual(['read:cancelled'])
    expect(outcomes.map(o => o.status)).toEqual(['cancelled', 'cancelled'])
    expect(kernel.remaining().toolCalls).toBe(7)
  })

  it('finishes the journal before publishing each result and preserves it on a write failure', async () => {
    const kernel = createRun()
    const { options, outcomes, execute } = harness(kernel.root)
    options.model = async () => ({ calls: ['read', 'delegate'] })
    options.tools.finished = async () => {
      expect(outcomes).toHaveLength(0)
      throw new Error('journal unavailable')
    }
    await expect(runAgentLoop(options)).rejects.toThrow('journal unavailable')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(outcomes[0]).toEqual({ status: 'ok', content: 'read' })
    expect(outcomes[1].status).toBe('skipped')
    kernel.finish(kernel.root.agentId, 'failed')
  })

  it('stops after a failed checkpoint without replaying a completed tool or leaving dangling calls', async () => {
    const kernel = createRun()
    const { options, outcomes, execute } = harness(kernel.root)
    options.model = async () => ({ calls: ['read', 'delegate'] })
    options.checkpoint = async phase => { if (phase === 'after-tool') throw new Error('checkpoint failed') }
    await expect(runAgentLoop(options)).rejects.toThrow('checkpoint failed')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(outcomes.map(o => o.status)).toEqual(['ok', 'skipped'])
    kernel.finish(kernel.root.agentId, 'failed')
  })
})
