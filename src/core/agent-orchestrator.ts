import type { AgentRuntime, AgentScope } from './runtime/agent-runtime'
import { reviewAcceptance, type AcceptanceEvaluator, type AcceptanceReview, type AcceptanceReviewBudget } from './acceptance-review'
import type { CoreEventBus } from './events/core-event-bus'
import type { AgentExecutionPort, AgentExecutionResult } from './execution/agent-execution'
import type { TaskResult, TaskScheduler, TaskSchedulerEvent, TaskSpec } from './task/task-scheduler'

export type AgentLifecycleEvent<T> =
  | Readonly<{
    type: 'agent-started'
    agentId: string
    parentAgentId: string
    taskId: string
    toolCallId: string
    index: number
  }>
  | Readonly<{
    type: 'agent-finished'
    agentId: string
    parentAgentId: string
    taskId: string
    toolCallId: string
    index: number
    state: ReturnType<AgentScope['snapshot']>['state']
    value?: T
    error?: string
    acceptanceReview?: AcceptanceReview
    retrying?: boolean
  }>

export type CodeyCoreEvent<T> =
  | Readonly<{ type: 'task-scheduler'; event: TaskSchedulerEvent }>
  | AgentLifecycleEvent<T>

export type AgentTaskOutput<T> = Readonly<{
  agentId: string
  agentState: ReturnType<AgentScope['snapshot']>['state']
  value?: T
  error?: string
  acceptanceReview?: AcceptanceReview
}>

export type AgentBatchResult<T> = Readonly<{
  execution: Readonly<{ batch: number; concurrentTasks: number; previousTasks: number }>
  results: readonly TaskResult<AgentTaskOutput<T>>[]
}>

export type AgentOrchestrator<T> = Readonly<{
  runBatch<M>(input: Readonly<{
    toolCallId: string
    parentAgentId: string
    parentTaskId: string
    tasks: readonly string[]
    taskIds: readonly string[]
    timeoutMs: number
    concurrency?: number
    /** Optional per-batch capability grant; the default remains the kernel's child tool set. */
    childTools?: readonly string[]
    metadata: M
    acceptance?: Readonly<{ evaluate: AcceptanceEvaluator<T>; maxRevisionAttempts: number }>
    execute: AgentExecutionPort<M, T>
  }>): Promise<AgentBatchResult<T>>
}>

export type AgentOrchestratorDependencies<T> = Readonly<{
  runtime: AgentRuntime
  events: CoreEventBus<CodeyCoreEvent<T>>
  createScheduler: <V>(options: Readonly<{
    concurrency: number
    signal: AbortSignal
    onEvent: (event: TaskSchedulerEvent) => void
  }>) => TaskScheduler<V>
  childTools: readonly string[]
  maxConcurrency: number
}>

/** Core-owned lifecycle and batch coordination; model/tool work arrives via an execution port. */
export function createAgentOrchestrator<T>(dependencies: AgentOrchestratorDependencies<T>): AgentOrchestrator<T> {
  let active = false
  let batchCount = 0
  let startedTasks = 0

  return Object.freeze({
    async runBatch<M>(input: Readonly<{
      toolCallId: string
      parentAgentId: string
      parentTaskId: string
      tasks: readonly string[]
      taskIds: readonly string[]
      timeoutMs: number
      concurrency?: number
      /** Explicit per-batch capability grant; omitted batches retain the default child set. */
      childTools?: readonly string[]
      metadata: M
      acceptance?: Readonly<{ evaluate: AcceptanceEvaluator<T>; maxRevisionAttempts: number }>
      execute: AgentExecutionPort<M, T>
    }>): Promise<AgentBatchResult<T>> {
      if (active) throw new Error('An agent batch is already active')
      if (!input.toolCallId || !input.parentAgentId || !input.parentTaskId || !input.tasks.length ||
          input.tasks.length !== input.taskIds.length || input.tasks.some(task => !task.trim()) ||
          new Set(input.taskIds).size !== input.taskIds.length ||
          !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0 ||
          (input.acceptance && (!Number.isSafeInteger(input.acceptance.maxRevisionAttempts) || input.acceptance.maxRevisionAttempts < 0))) throw new Error('Invalid agent batch')
      const concurrency = input.concurrency ?? Math.min(dependencies.maxConcurrency, input.tasks.length)
      if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > dependencies.maxConcurrency) {
        throw new Error('Agent batch exceeds its concurrency limit')
      }

      active = true
      const execution = {
        batch: ++batchCount,
        concurrentTasks: Math.min(concurrency, input.tasks.length),
        previousTasks: startedTasks,
      }
      startedTasks += input.tasks.length
      const drains = new Map(input.taskIds.map(taskId => {
        let resolve!: () => void
        const promise = new Promise<void>(done => { resolve = done })
        return [taskId, { started: false, promise, resolve }]
      }))
      const scheduler = dependencies.createScheduler<AgentTaskOutput<T>>({
        concurrency,
        signal: dependencies.runtime.root.signal,
        onEvent: event => {
          if (event.type === 'task-state' && event.state === 'running') {
            const drain = drains.get(event.taskId)
            if (drain) drain.started = true
          }
        },
      })

      input.tasks.forEach((task, index) => {
        const taskId = input.taskIds[index]
        const spec: TaskSpec = {
          id: taskId, parentTaskId: input.parentTaskId, label: task, timeoutMs: input.timeoutMs,
          maxAttempts: 1 + (input.acceptance?.maxRevisionAttempts ?? 0),
        }
        let acceptanceFeedback: string | undefined
        scheduler.add(spec, async context => {
          let child: AgentScope | undefined
          let removeAbort = () => {}
          let output: AgentExecutionResult<T> | undefined
          let failure: string | undefined
          let acceptanceReview: AcceptanceReview | undefined
          try {
            child = dependencies.runtime.spawn(input.parentAgentId, {
              tools: input.childTools ?? dependencies.childTools, timeoutMs: input.timeoutMs,
            })
            const childScope = child
            const abortChild = () => {
              try { dependencies.runtime.cancel(childScope.agentId) } catch { /* Already terminal. */ }
            }
            if (context.signal.aborted) abortChild()
            else {
              context.signal.addEventListener('abort', abortChild, { once: true })
              removeAbort = () => context.signal.removeEventListener('abort', abortChild)
            }
            await dependencies.events.publish({
              type: 'agent-started', agentId: child.agentId, parentAgentId: input.parentAgentId,
              taskId, toolCallId: input.toolCallId, index,
            })
            output = await input.execute({
              agent: child, task, taskId, toolCallId: input.toolCallId, index,
              attempt: context.attempt, acceptanceFeedback, metadata: input.metadata,
            })
            if (output.success === false || output.error !== undefined) {
              failure = output.error || 'Agent reported failure'
              dependencies.runtime.finish(child.agentId, 'failed')
            } else {
              if (input.acceptance) {
                const artifacts = (output.artifacts ?? []).map(artifact => context.publishArtifact(artifact))
                const reviewBudget: AcceptanceReviewBudget = Object.freeze({
                  agentId: child.agentId,
                  signal: child.signal,
                  beginRequest: () => child!.beginRequest(),
                  chargeAttempt: () => child!.chargeAttempt(),
                  reserveTokens: (tokensIn, tokensOut) => child!.reserveTokens(tokensIn, tokensOut),
                })
                try {
                  acceptanceReview = await reviewAcceptance({
                    taskId, goal: task, result: { state: 'completed', value: output.value }, artifacts,
                  }, input.acceptance.evaluate, reviewBudget)
                } catch (cause) {
                  if (context.signal.aborted || child.signal.aborted) throw cause
                  const detail = cause instanceof Error ? cause.message : 'Unknown acceptance review error'
                  acceptanceReview = {
                    decision: 'human_review',
                    rationale: 'Automatic acceptance review unavailable: ' + detail.slice(0, 400),
                    evidence: [{ source: 'task-result', detail: 'The agent produced a result, but its automatic acceptance review could not be completed.' }],
                    risks: ['Manual verification is required; the result was not automatically accepted.'],
                  }
                }
                if (acceptanceReview.decision === 'revise') {
                  acceptanceFeedback = acceptanceReview.feedback
                  failure = acceptanceFeedback
                } else if (acceptanceReview.decision === 'human_review') {
                  failure = `Human review required: ${acceptanceReview.rationale}`
                }
              }
              dependencies.runtime.finish(child.agentId, 'completed')
            }
          } catch (cause) {
            failure = cause instanceof Error ? cause.message : 'Agent execution failed'
            if (child) {
              try { dependencies.runtime.finish(child.agentId, 'failed') } catch { /* Preserve the first failure. */ }
            }
          } finally {
            removeAbort()
            drains.get(taskId)?.resolve()
          }

          const agentId = child?.agentId ?? `unstarted-${taskId}`
          const agentState = child?.snapshot().state ?? 'failed'
          if (!failure && agentState !== 'completed') failure = `Agent ${agentState}`
          const taskOutput: AgentTaskOutput<T> = {
            agentId,
            agentState,
            ...(output ? { value: output.value } : {}),
            ...(failure ? { error: failure } : {}),
            ...(acceptanceReview ? { acceptanceReview } : {}),
          }
          if (child) await dependencies.events.publish({
            type: 'agent-finished', agentId, parentAgentId: input.parentAgentId, taskId,
            toolCallId: input.toolCallId, index, state: agentState,
            ...(output ? { value: output.value } : {}), ...(failure ? { error: failure } : {}),
            ...(acceptanceReview ? { acceptanceReview } : {}),
            ...(acceptanceReview?.decision === 'revise' && context.attempt < 1 + (input.acceptance?.maxRevisionAttempts ?? 0) && !context.signal.aborted
              ? { retrying: true } : {}),
          })
          return {
            value: taskOutput,
            success: !failure && agentState === 'completed',
            ...(failure ? { error: failure } : {}),
            ...(input.acceptance ? { retry: acceptanceReview?.decision === 'revise' } : {}),
            ...(!input.acceptance && output?.artifacts ? { artifacts: output.artifacts.map(artifact => agentState === 'completed' ? artifact : { ...artifact, validationStatus: 'failed' }) } : {}),
          }
        })
      })

      try {
        const results = await scheduler.run()
        // The scheduler marks cancelled tasks terminal immediately; still drain every executor
        // that had started so its Agent terminal event and host journal writes are durable.
        await Promise.all([...drains.values()].filter(drain => drain.started).map(drain => drain.promise))
        await dependencies.events.flush()
        return { execution, results }
      } finally {
        active = false
      }
    },
  })
}
