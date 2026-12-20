import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentRuntime, type AgentRuntimeOptions } from '../src/core/runtime/agent-runtime'

const options: AgentRuntimeOptions = {
  taskId: 'task', runId: 'run', maxDepth: 2, timeoutMs: 60_000,
  tools: ['read', 'write', 'private'], delegableTools: ['read', 'write', 'other'],
  budget: { requests: 3, attempts: 4, toolCalls: 2, children: 3 },
}
const registered = new Set(['read', 'write', 'private', 'other'])

afterEach(() => vi.useRealTimers())

describe('Agent Runtime Kernel (plain Node, no Electron)', () => {
  it('intersects parent, host and requested permissions, even across two delegations', () => {
    const kernel = createAgentRuntime(options)
    const { root } = kernel
    const tools = ['read', 'private', 'other']
    const child = kernel.spawn(root.agentId, { tools })
    tools.push('write')
    const grandchild = kernel.spawn(child.agentId, { tools: [...registered] })
    expect(grandchild.snapshot()).toMatchObject({ taskId: 'task', runId: 'run', parentAgentId: child.agentId, depthRemaining: 0 })
    expect(kernel.snapshots().map(agent => agent.depthRemaining)).toEqual([2, 1, 0])
    expect([...registered].filter(grandchild.allowsTool)).toEqual(['read'])
    expect(() => grandchild.chargeTool('write', registered)).toThrow('not permitted')
    grandchild.chargeTool('read', registered)
    expect(() => kernel.spawn(grandchild.agentId, { tools: [] })).toThrow('depth')
    expect(kernel.remaining().children).toBe(1)
    kernel.finish(root.agentId, 'completed')
  })

  it('fails closed for unknown tools and missing delegation grants', () => {
    const kernel = createAgentRuntime({ ...options, tools: 'registered', delegableTools: undefined })
    const child = kernel.spawn(kernel.root.agentId, { tools: ['read'] })
    expect(child.allowsTool('read')).toBe(false)
    expect(() => kernel.root.chargeTool('unregistered', registered)).toThrow('not permitted')
    expect(() => kernel.spawn('other-run', { tools: [] })).toThrow('Unknown agent')
    kernel.cancel(kernel.root.agentId)
  })

  it('never refunds a child slot or gives a new logical request budget to a child', () => {
    const kernel = createAgentRuntime(options)
    for (const n of [3, 2, 1]) {
      const child = kernel.spawn(kernel.root.agentId, { tools: [] })
      expect(child.beginRequest()).toBe(n)
      kernel.finish(child.agentId, 'completed')
      expect(() => child.chargeAttempt()).toThrow()
    }
    expect(() => kernel.spawn(kernel.root.agentId, { tools: [] })).toThrow('creation budget')
    expect(() => kernel.root.beginRequest()).toThrow('requests')
    expect(kernel.root.snapshot().state).toBe('budget_exhausted')
    expect(kernel.remaining()).toEqual({ ...options.budget, children: 0, requests: 0 })
  })

  it('admits at most the shared number of concurrent attempts and tool calls', async () => {
    const kernel = createAgentRuntime({ ...options, budget: { ...options.budget, attempts: 2 } })
    const children = Array.from({ length: 3 }, () => kernel.spawn(kernel.root.agentId, { tools: ['read'] }))
    const settled = await Promise.allSettled(children.map(async child => {
      await Promise.resolve()
      child.chargeAttempt()
      child.chargeTool('read', registered)
    }))
    expect(settled.filter(r => r.status === 'fulfilled')).toHaveLength(2)
    expect(kernel.remaining()).toMatchObject({ attempts: 0, toolCalls: 0 })
    expect(() => kernel.root.chargeTool('read', registered)).toThrow('toolCalls')
    expect(kernel.snapshots().every(s => s.state !== 'running')).toBe(true)
  })

  it('cancels only a subtree, then closes siblings on parent success and ignores late finishes', () => {
    vi.useFakeTimers()
    const kernel = createAgentRuntime(options)
    const child = kernel.spawn(kernel.root.agentId, { tools: [] })
    const grandchild = kernel.spawn(child.agentId, { tools: [] })
    const sibling = kernel.spawn(kernel.root.agentId, { tools: [] })
    kernel.cancel(child.agentId)
    expect(child.signal.aborted).toBe(true)
    expect(grandchild.snapshot().state).toBe('parent_terminated')
    expect(sibling.signal.aborted).toBe(false)
    sibling.chargeAttempt()
    kernel.finish(kernel.root.agentId, 'completed')
    kernel.finish(sibling.agentId, 'completed')
    kernel.cancel(kernel.root.agentId)
    expect(sibling.snapshot().state).toBe('parent_terminated')
    expect(kernel.root.snapshot().state).toBe('completed')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('seals every descendant before a synchronous abort handler can submit late work', () => {
    const kernel = createAgentRuntime(options)
    const child = kernel.spawn(kernel.root.agentId, { tools: [] })
    const sibling = kernel.spawn(kernel.root.agentId, { tools: [] })
    const late = vi.fn(() => kernel.finish(sibling.agentId, 'completed'))
    child.signal.addEventListener('abort', late)
    kernel.cancel(kernel.root.agentId)
    expect(late).toHaveBeenCalledOnce()
    expect(sibling.snapshot().state).toBe('parent_terminated')
    expect(() => sibling.beginRequest()).toThrow()
  })

  it('limits child deadlines and distinguishes a local timeout from a root cancellation', () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const kernel = createAgentRuntime({ ...options, signal: controller.signal })
    const child = kernel.spawn(kernel.root.agentId, { tools: [], timeoutMs: 100 })
    const longer = kernel.spawn(child.agentId, { tools: [], timeoutMs: 5000 })
    vi.advanceTimersByTime(101)
    expect(child.snapshot().state).toBe('timeout')
    expect(longer.signal.aborted).toBe(true)
    expect(kernel.root.signal.aborted).toBe(false)
    controller.abort()
    expect(kernel.root.snapshot().state).toBe('cancelled')
    expect(vi.getTimerCount()).toBe(0)
    const stopped = createAgentRuntime({ ...options, signal: controller.signal })
    expect(() => stopped.root.beginRequest()).toThrow()
    expect(() => stopped.spawn(stopped.root.agentId, { tools: [] })).toThrow()
    expect(stopped.remaining()).toEqual(options.budget)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects unsafe quota %s', invalid => {
    expect(() => createAgentRuntime({ ...options, maxDepth: invalid })).toThrow(RangeError)
    expect(() => createAgentRuntime({ ...options, timeoutMs: invalid })).toThrow(RangeError)
    expect(() => createAgentRuntime({ ...options, budget: { ...options.budget, attempts: invalid } })).toThrow(RangeError)
  })
})
