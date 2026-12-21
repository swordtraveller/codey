import type { AgentRuntime, AgentScope } from './runtime/agent-runtime'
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
  }>

export type CodeyCoreEvent<T> =
  | Readonly<{ type: 'task-scheduler'; event: TaskSchedulerEvent }>
  | AgentLifecycleEvent<T>

export type AgentTaskOutput<T> = Readonly<{
  agentId: string
  agentState: ReturnType<AgentScope['snapshot']>['state']
  value?: T
  error?: string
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
    metadata: M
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
      metadata: M
      execute: AgentExecutionPort<M, T>
    }>): Promise<AgentBatchResult<T>> {
      if (active) throw new Error('An agent batch is already active')
      if (!input.toolCallId || !input.parentAgentId || !input.parentTaskId || !input.tasks.length ||
          input.tasks.length !== input.taskIds.length || input.tasks.some(task => !task.trim()) ||
          new Set(input.taskIds).size !== input.taskIds.length ||
          !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new Error('Invalid agent batch')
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
        const spec: TaskSpec = { id: taskId, parentTaskId: input.parentTaskId, label: task, timeoutMs: input.timeoutMs }
        scheduler.add(spec, async context => {
          let child: AgentScope | undefined
          let removeAbort = () => {}
          let output: AgentExecutionResult<T> | undefined
          let failure: string | undefined
          try {
            child = dependencies.runtime.spawn(input.parentAgentId, { tools: dependencies.childTools, timeoutMs: input.timeoutMs })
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
              attempt: context.attempt, metadata: input.metadata,
            })
            if (output.success === false || output.error !== undefined) {
              failure = output.error || 'Agent reported failure'
              dependencies.runtime.finish(child.agentId, 'failed')
            } else dependencies.runtime.finish(child.agentId, 'completed')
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
          }
          if (child) await dependencies.events.publish({
            type: 'agent-finished', agentId, parentAgentId: input.parentAgentId, taskId,
            toolCallId: input.toolCallId, index, state: agentState,
            ...(output ? { value: output.value } : {}), ...(failure ? { error: failure } : {}),
          })
          return {
            value: taskOutput,
            success: !failure && agentState === 'completed',
            ...(failure ? { error: failure } : {}),
            ...(output?.artifacts ? { artifacts: output.artifacts.map(artifact => agentState === 'completed' ? artifact : { ...artifact, validationStatus: 'failed' }) } : {}),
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