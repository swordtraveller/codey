import type { AgentScope } from '../runtime/agent-runtime'

/** One logical request. Provider retries stay inside the model port. */
export type AgentStep<Definition> = Readonly<{
  requestIndex: number
  isFinalRequest: boolean
  signal?: AbortSignal
  tools: Definition[]
  isRegistered(name: string): boolean
}>

export type ModelReply<Call> = Readonly<{
  text?: string | null
  calls?: Call[]
  incomplete?: boolean
}>

export type ToolOutcome = Readonly<{
  content: string
  status: 'ok' | 'failed' | 'cancelled' | 'rejected' | 'skipped'
}>

export type ContextPort<Input, Definition, Call> = {
  prepare(step: AgentStep<Definition>): Promise<Input>
  appendBatch(text: string | null, calls: Call[], rejected: boolean, step: AgentStep<Definition>): void
  appendResult(call: Call, outcome: ToolOutcome): void
}

export type ModelPort<Input, Definition, Call> = (
  input: Input, step: AgentStep<Definition>,
) => Promise<ModelReply<Call>>

export type ToolPort<Definition, Call> = {
  list(): Definition[]
  name(definition: Definition): string
  callName(call: Call): string
  started?(call: Call): Promise<void>
  execute(call: Call, step: AgentStep<Definition>): Promise<{ content: string; failed?: boolean }>
  formatError?(error: unknown): string
  finished?(call: Call, outcome: ToolOutcome): Promise<void>
}

export type CheckpointPort = (phase: 'before-request' | 'before-tools' | 'after-tool') => Promise<void>

export type AgentEngineOptions<Input, Definition, Call> = {
  /** Desktop legacy calls can explicitly omit the scope. Use a scope for shared budgets and permissions. */
  agent: AgentScope | undefined
  signal?: AbortSignal
  limits: { modelRequestsPerRound: number; toolCallsPerRequest: number }
  context: ContextPort<Input, Definition, Call>
  model: ModelPort<Input, Definition, Call>
  tools: ToolPort<Definition, Call>
  checkpoint?: CheckpointPort
  interruptionMessage?(): string
}

export type AgentLoopResult = Readonly<{ status: 'completed' | 'incomplete'; text: string }>

export function executionSignal(signal?: AbortSignal, agent?: AgentScope): AbortSignal | undefined {
  if (!agent || signal === agent.signal) return signal
  return signal ? AbortSignal.any([signal, agent.signal]) : agent.signal
}

const finalNote = 'Tool calls are not allowed on the final model request of a round. The round budget is now exhausted. Respond with a text-only wrap-up: whether the task is complete, concrete progress so far (files changed, findings, verification status), and the next steps to resume in a new round.'
const limitError = 'The conversation round exceeded the configured model-request limit'

async function dispatchTool<Input, Definition, Call>(
  options: AgentEngineOptions<Input, Definition, Call>, call: Call,
  step: AgentStep<Definition>, registered: ReadonlySet<string>,
): Promise<ToolOutcome> {
  const { agent, tools } = options
  try {
    step.signal?.throwIfAborted()
    agent?.chargeTool(tools.callName(call), registered)
    const result = await tools.execute(call, step)
    step.signal?.throwIfAborted()
    return { content: result.content, status: result.failed ? 'failed' : 'ok' }
  } catch (error) {
    if (step.signal?.aborted) {
      return { status: 'cancelled', content: options.interruptionMessage?.() ?? 'Agent interrupted' }
    }
    const content = tools.formatError?.(error) ?? `Error: ${error instanceof Error ? error.message : 'Tool failed'}`
    return { status: 'failed', content }
  }
}

/** Drive one root or child round. The owner of the scope, not this loop, seals its lifecycle. */
export async function runAgentLoop<Input, Definition, Call>(
  options: AgentEngineOptions<Input, Definition, Call>,
): Promise<AgentLoopResult> {
  const { agent, limits, context, tools, checkpoint } = options
  const signal = executionSignal(options.signal, agent)
  const { modelRequestsPerRound, toolCallsPerRequest } = limits
  if (!Number.isSafeInteger(modelRequestsPerRound) || modelRequestsPerRound < 1 ||
      !Number.isSafeInteger(toolCallsPerRequest) || toolCallsPerRequest < 0) {
    throw new RangeError('Invalid agent execution limits')
  }

  for (let requestIndex = 0; requestIndex < modelRequestsPerRound; requestIndex++) {
    signal?.throwIfAborted()
    await checkpoint?.('before-request')
    signal?.throwIfAborted()
    const remaining = modelRequestsPerRound - requestIndex
    const isFinalRequest = Math.min(remaining, agent?.beginRequest() ?? remaining) <= 1
    // Rebuild after admission, never during a batch: a tool unlocked by call N
    // cannot authorize call N+1 until the model has seen the new capability.
    const definitions = tools.list().filter(tool => !agent || agent.allowsTool(tools.name(tool)))
    const registered = new Set(definitions.map(tool => tools.name(tool)).filter(Boolean))
    const step: AgentStep<Definition> = {
      requestIndex, isFinalRequest, signal, tools: definitions, isRegistered: name => registered.has(name),
    }
    const input = await context.prepare(step)
    signal?.throwIfAborted()
    const reply = await options.model(input, step)
    signal?.throwIfAborted()
    if (reply.incomplete) return { status: 'incomplete', text: reply.text ?? '' }
    const calls = reply.calls ?? []
    if (!calls.length) {
      const text = reply.text?.trim()
      if (!text) throw new Error('The model returned an empty response')
      return { status: 'completed', text }
    }

    const rejected = isFinalRequest || calls.length > toolCallsPerRequest
    context.appendBatch(reply.text ?? null, calls, rejected, step)
    if (rejected) {
      const content = isFinalRequest ? finalNote : `The previous response contained ${calls.length} tool calls, exceeding the per-request limit of ${toolCallsPerRequest}. None of them were executed. Respond again with at most ${toolCallsPerRequest} tool calls: keep only the most essential ones and defer the rest to later requests.`
      for (const call of calls) context.appendResult(call, { status: 'rejected', content })
      if (isFinalRequest) throw new Error(`${limitError}. The final response attempted tool calls; they were rejected. Ask the model to continue to resume from the recorded progress.`)
      continue
    }

    // Only execution errors are recoverable. A failed journal/checkpoint must
    // stop the loop, never cause a tool with side effects to be replayed.
    let paired = 0
    try {
      signal?.throwIfAborted()
      await checkpoint?.('before-tools')
      for (const call of calls) {
        signal?.throwIfAborted()
        await tools.started?.(call)
        const outcome = await dispatchTool(options, call, step, registered)
        try {
          // Journal/approval writes precede UI publication. Keep the real
          // result even if finalization fails after a side effect.
          await tools.finished?.(call, outcome)
        } finally {
          paired++
          context.appendResult(call, outcome)
        }
        signal?.throwIfAborted()
        await checkpoint?.('after-tool')
        signal?.throwIfAborted()
      }
    } finally {
      // A continuation must never see dangling calls, even if persistence
      // failed between two results. Never dispatch or charge unstarted calls.
      if (paired < calls.length) {
        const pending: ToolOutcome = signal?.aborted
          ? { status: 'cancelled', content: options.interruptionMessage?.() ?? 'Agent interrupted' }
          : { status: 'skipped', content: 'Tool execution interrupted before a result was recorded' }
        for (const call of calls.slice(paired)) context.appendResult(call, pending)
      }
    }
  }
  throw new Error(limitError)
}
