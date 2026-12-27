import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { AgentState } from '../../shared/agent-state'
import { isValidAgentProfile, snapshotAgentProfile, type AgentProfile } from '../../shared/agent-profile'

export type { AgentProfile } from '../../shared/agent-profile'
export type { AgentState } from '../../shared/agent-state'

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
  profileId?: string
  depthRemaining: number
  state: AgentState
}>

/** Reservations are synchronous and shared across siblings. Missing usage keeps
 * the full debit, including on abort or retry; reported usage settles once. */
export type TokenReservation = Readonly<{
  reserved: number
  maxOutput: number
  settle(actual?: number): void
}>

/** The execution loop gets only this capability, not registry or sibling access. */
export type AgentScope = Readonly<{
  agentId: string
  signal: AbortSignal
  profile?: AgentProfile
  snapshot(): AgentSnapshot
  allowsTool(name: string): boolean
  /** Admit a logical turn step and return its pre-charge balance (1 means text-only wrap-up). */
  beginRequest(): number
  chargeAttempt(): void
  reserveTokens(input: number, output: number, audit?: boolean): TokenReservation | undefined
  chargeTool(name: string, registered: ReadonlySet<string>): void
}>

export type AgentRuntimeOptions = {
  taskId: string
  runId: string
  budget: AgentBudget
  tokenLimit?: number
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
  const tokenLimit = count('tokenLimit', options.tokenLimit ?? 0)
  let balance = tokenLimit
  let rootReserve = 0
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

  function reserveTokens(entry: Entry, input: number, output: number, audit = false): TokenReservation | undefined {
    check(entry)
    if (!tokenLimit) return undefined
    count('input', input)
    if (!count('output', output)) throw new RangeError('Invalid output')
    // Protect the latest parent prompt, space for reports and a wrap-up.
    const forRoot = !entry.parent && !audit
    const available = balance - (forRoot ? 0 : rootReserve) - input
    if (available < Math.min(256, output)) {
      const error = new Error(`Agent token budget exhausted: ${tokenLimit} tokens per round`)
      if (!audit) terminate(entry, 'budget_exhausted', error)
      throw error
    }
    const maxOutput = Math.min(output, available)
    const reserved = input + maxOutput
    balance -= reserved
    if (forRoot) rootReserve = input + Math.min(output, 2048) + 8192
    let settled = false
    return {
      reserved, maxOutput,
      settle(actual) {
        if (settled) return
        settled = true
        // Keep a negative balance if a provider exceeds our local estimate:
        // later siblings refund only their own unused reservations.
        if (actual !== undefined && Number.isSafeInteger(actual) && actual >= 0) balance += reserved - actual
      },
    }
  }

  function register(parent: Entry | undefined, depthRemaining: number, deadline: number,
    tools: Set<string> | 'registered', profile?: AgentProfile): Entry {
    const agentId = randomUUID()
    const controller = new AbortController()
    const safeProfile = profile ? snapshotAgentProfile(profile) : undefined
    const allowsTool = (name: string): boolean => tools === 'registered' || tools.has(name)
    const scope: AgentScope = Object.freeze({
      agentId, signal: controller.signal, profile: safeProfile, allowsTool,
      snapshot: () => ({ taskId, runId, agentId, parentAgentId: parent?.scope.agentId,
        ...(safeProfile ? { profileId: safeProfile.id } : {}), depthRemaining, state: entry.state }),
      beginRequest: () => charge(entry, 'requests'),
      reserveTokens: (input: number, output: number, audit?: boolean) => reserveTokens(entry, input, output, audit),
      chargeAttempt: () => { charge(entry, 'attempts') },
      chargeTool: (name: string, registered: ReadonlySet<string>) => {
        // Rejected names are not legitimate tool calls and must not consume the
        // shared admission quota. Validate first, then charge atomically.
        if (!registered.has(name) || !allowsTool(name)) throw new Error(`Tool not permitted: ${name}`)
        charge(entry, 'toolCalls')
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
    tokensRemaining: () => tokenLimit ? Math.max(0, balance) : undefined,
    remaining: (): AgentBudget => ({ ...remaining }),
    snapshots: (): AgentSnapshot[] => Array.from(registry.values(), entry => entry.scope.snapshot()),
    spawn(parentId: string, request: { tools: readonly string[]; timeoutMs?: number; profile?: AgentProfile }): AgentScope {
      const parent = lookup(parentId)
      check(parent)
      const { depthRemaining } = parent.scope.snapshot()
      if (!depthRemaining) throw new Error('Agent delegation depth exhausted')
      if (!remaining.children) throw new Error('Agent creation budget exhausted')
      const profile = request.profile
      if (profile !== undefined && !isValidAgentProfile(profile)) {
        throw new Error('Invalid agent profile')
      }
      const deadline = request.timeoutMs === undefined ? parent.deadline
        : Math.min(parent.deadline, performance.now() + duration(request.timeoutMs))
      const profileTools = profile ? new Set(profile.tools) : undefined
      const tools = new Set(request.tools.filter(name => delegable.has(name) && parent.scope.allowsTool(name) &&
        (!profileTools || profileTools.has(name))))
      remaining.children--
      return register(parent, depthRemaining - 1, deadline, tools, profile).scope
    },
    cancel(id: string): void { terminate(lookup(id), 'cancelled') },
    finish(id: string, state: 'completed' | 'failed'): void {
      const entry = lookup(id)
      expire(entry)
      terminate(entry, state)
    },
  }
}

export type AgentRuntime = ReturnType<typeof createAgentRuntime>
