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
  it('reserves in-flight costs atomically, keeps parent headroom and never refunds twice', () => {
    const kernel = createAgentRuntime({ ...options, tokenLimit: 30_000 })
    const { root } = kernel
    const initial = root.reserveTokens(3000, 2000)!
    initial.settle(4000)
    initial.settle(0)
    expect(kernel.tokensRemaining()).toBe(26_000)
    const a = kernel.spawn(root.agentId, { tools: [] })
    const b = kernel.spawn(root.agentId, { tools: [] })
    const first = a.reserveTokens(5000, 6000)!
    const second = b.reserveTokens(1000, 4000)!
    expect(second.maxOutput).toBe(808)
    expect(() => a.reserveTokens(1, 500)).toThrow('token budget')
    expect(a.snapshot().state).toBe('budget_exhausted')
    expect(() => root.reserveTokens(10, 800, true)).toThrow('token budget')
    expect(root.signal.aborted).toBe(false)
    second.settle()
    second.settle(0)
    first.settle(10_500)
    expect(kernel.tokensRemaining()).toBe(13_692)
    expect(root.reserveTokens(10_000, 8000)?.maxOutput).toBe(3692)
    expect(kernel.tokensRemaining()).toBe(0)
    kernel.finish(root.agentId, 'completed')
  })

  it('retains provider overages against outstanding reservations and rejects unsafe limits', () => {
    for (const tokenLimit of [-1, 1.5, NaN, Infinity]) expect(() => createAgentRuntime({ ...options, tokenLimit })).toThrow()
    const kernel = createAgentRuntime({ ...options, tokenLimit: 2000 })
    const a = kernel.root.reserveTokens(500, 500)!
    const b = kernel.root.reserveTokens(500, 500)!
    a.settle(1700)
    b.settle(400)
    expect(kernel.tokensRemaining()).toBe(0)
    expect(() => kernel.root.reserveTokens(1, 1)).toThrow('token budget')
  })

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

  it('rejects child creation at the shared ceiling without terminating the parent', () => {
    const kernel = createAgentRuntime({ ...options, budget: { ...options.budget, children: 1 } })
    const child = kernel.spawn(kernel.root.agentId, { tools: [] })
    expect(() => kernel.spawn(kernel.root.agentId, { tools: [] })).toThrow('creation budget')
    expect(kernel.root.snapshot().state).toBe('running')
    expect(kernel.root.beginRequest()).toBe(options.budget.requests)
    expect(child.snapshot().state).toBe('running')
    kernel.finish(kernel.root.agentId, 'completed')
    expect(child.snapshot().state).toBe('parent_terminated')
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
  it('does not spend tool-call quota on rejected tool names', () => {
    const kernel = createAgentRuntime({ ...options, tools: ['read'], budget: { ...options.budget, toolCalls: 1 } })
    expect(() => kernel.root.chargeTool('unknown', registered)).toThrow('not permitted')
    expect(kernel.remaining().toolCalls).toBe(1)
    expect(() => kernel.root.chargeTool('private', registered)).toThrow('not permitted')
    expect(kernel.remaining().toolCalls).toBe(1)
    kernel.root.chargeTool('read', registered)
    expect(kernel.remaining().toolCalls).toBe(0)
  })
})
