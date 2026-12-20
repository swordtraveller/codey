import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

export type AgentState = 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'parent_terminated' | 'budget_exhausted'

/** Non-refundable admission counters. The entire tree shares one ledger. */
export type AgentBudget = Readonly<{
  requests: number
  attempts: number
  toolCalls: number
  children: number
}>

export type AgentSnapshot = Readonly<{
  taskId: string
  runId: string
  agentId: string
  parentAgentId?: string
  depthRemaining: number
  state: AgentState
}>

/** The execution loop gets only this capability, not registry or sibling access. */
export type AgentScope = Readonly<{
  agentId: string
  signal: AbortSignal
  snapshot(): AgentSnapshot
  allowsTool(name: string): boolean
  /** Admit a logical turn step and return its pre-charge balance (1 means text-only wrap-up). */
  beginRequest(): number
  chargeAttempt(): void
  chargeTool(name: string, registered: ReadonlySet<string>): void
}>

export type AgentRuntimeOptions = {
  taskId: string
  runId: string
  budget: AgentBudget
  maxDepth: number
  timeoutMs: number
  signal?: AbortSignal
  /** Only the host can grant the root all currently registered tools. */
  tools: 'registered' | readonly string[]
  /** Explicit host policy; nothing is delegable by default. */
  delegableTools?: readonly string[]
}

type Entry = {
  scope: AgentScope
  state: AgentState
  parent?: Entry
  controller: AbortController
  deadline: number
  timer: NodeJS.Timeout
}

function count(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Invalid ${name}`)
  return value
}

function duration(ms: number): number {
  if (!Number.isInteger(ms) || ms <= 0 || ms > 2_147_483_647) throw new RangeError('Invalid timeoutMs')
  return ms
}

/** One trusted owner per authorized run. All admissions are synchronous on one Node event loop. */
export function createAgentRuntime(options: AgentRuntimeOptions) {
  const { taskId, runId, signal, budget } = options
  if (!taskId || !runId) throw new Error('Missing taskId or runId')
  const remaining = {
    requests: count('requests', budget.requests),
    attempts: count('attempts', budget.attempts),
    toolCalls: count('toolCalls', budget.toolCalls),
    children: count('children', budget.children),
  }
  const delegable = new Set(options.delegableTools)
  const registry = new Map<string, Entry>()

  function lookup(id: string): Entry {
    const entry = registry.get(id)
    if (!entry) throw new Error('Unknown agent in this run')
    return entry
  }

  function terminate(entry: Entry, state: Exclude<AgentState, 'running'>, reason?: Error): void {
    if (entry.state !== 'running') return
    // Parents are inserted before children. Seal the whole subtree before any
    // synchronous abort listener can re-enter, finish a sibling, or delegate.
    const closing = new Set([entry])
    for (const candidate of registry.values()) {
      if (candidate.state === 'running' && candidate.parent && closing.has(candidate.parent)) closing.add(candidate)
    }
    for (const current of closing) {
      current.state = current === entry ? state : 'parent_terminated'
      clearTimeout(current.timer)
    }
    if (!entry.parent) signal?.removeEventListener('abort', cancelRoot)
    for (const current of closing) {
      const cause = current === entry ? reason : undefined
      current.controller.abort(cause ?? new Error(`Agent ${current.state}`))
    }
  }

  function expire(entry: Entry): void {
    // Timers can be delayed by busy JS. Reject new work synchronously at the deadline.
    if (performance.now() >= entry.deadline) terminate(entry, 'timeout', new Error('Agent timed out'))
  }

  function check(entry: Entry): void {
    expire(entry)
    entry.controller.signal.throwIfAborted()
    if (entry.state !== 'running') throw new Error(`Agent ${entry.state}`)
  }

  function charge(entry: Entry, resource: Exclude<keyof AgentBudget, 'children'>): number {
    check(entry)
    if (remaining[resource] === 0) {
      const error = new Error(`Agent budget exhausted: ${resource}`)
      terminate(entry, 'budget_exhausted', error)
      throw error
    }
    return remaining[resource]--
  }

  function register(parent: Entry | undefined, depthRemaining: number, deadline: number, tools: Set<string> | 'registered'): Entry {
    const agentId = randomUUID()
    const controller = new AbortController()
    const allowsTool = (name: string): boolean => tools === 'registered' || tools.has(name)
    const scope: AgentScope = Object.freeze({
      agentId, signal: controller.signal, allowsTool,
      snapshot: () => ({ taskId, runId, agentId, parentAgentId: parent?.scope.agentId, depthRemaining, state: entry.state }),
      beginRequest: () => charge(entry, 'requests'),
      chargeAttempt: () => { charge(entry, 'attempts') },
      chargeTool: (name: string, registered: ReadonlySet<string>) => {
        charge(entry, 'toolCalls')
        if (!registered.has(name) || !allowsTool(name)) throw new Error(`Tool not permitted: ${name}`)
      },
    })
    const timer = setTimeout(() => terminate(entry, 'timeout', new Error('Agent timed out')),
      Math.ceil(deadline - performance.now())).unref()
    const entry: Entry = { scope, parent, controller, timer, deadline, state: 'running' }
    registry.set(agentId, entry)
    return entry
  }

  const root = register(undefined, count('maxDepth', options.maxDepth), performance.now() + duration(options.timeoutMs),
    options.tools === 'registered' ? 'registered' : new Set(options.tools))
  function cancelRoot(): void { terminate(root, 'cancelled') }
  if (signal?.aborted) cancelRoot()
  else signal?.addEventListener('abort', cancelRoot, { once: true })

  return {
    root: root.scope,
    remaining: (): AgentBudget => ({ ...remaining }),
    snapshots: (): AgentSnapshot[] => Array.from(registry.values(), entry => entry.scope.snapshot()),
    spawn(parentId: string, request: { tools: readonly string[]; timeoutMs?: number }): AgentScope {
      const parent = lookup(parentId)
      check(parent)
      const { depthRemaining } = parent.scope.snapshot()
      if (!depthRemaining) throw new Error('Agent delegation depth exhausted')
      if (!remaining.children) throw new Error('Agent creation budget exhausted')
      const deadline = request.timeoutMs === undefined ? parent.deadline
        : Math.min(parent.deadline, performance.now() + duration(request.timeoutMs))
      const tools = new Set(request.tools.filter(name => delegable.has(name) && parent.scope.allowsTool(name)))
      remaining.children--
      return register(parent, depthRemaining - 1, deadline, tools).scope
    },
    cancel(id: string): void { terminate(lookup(id), 'cancelled') },
    finish(id: string, state: 'completed' | 'failed'): void {
      const entry = lookup(id)
      expire(entry)
      terminate(entry, state)
    },
  }
}
