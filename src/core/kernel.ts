import { createAgentOrchestrator, type AgentOrchestrator, type CodeyCoreEvent } from './agent-orchestrator'
import { createArtifactRegistry, type ArtifactRegistry } from './artifact-registry'
import { createCoreEventBus, type CoreEventBus } from './events/core-event-bus'
import { createAgentRuntime, type AgentRuntime, type AgentRuntimeOptions, type AgentScope } from './runtime/agent-runtime'
import { createTaskScheduler, type TaskScheduler, type TaskSchedulerEvent, type TaskSchedulerOptions } from './task/task-scheduler'

export type CodeyKernelOptions<T> = Readonly<{
  agent: AgentRuntimeOptions
  childTools: readonly string[]
  maxConcurrency: number
  now?: () => number
}>

export type CodeyKernel<T> = Readonly<{
  agents: AgentRuntime
  root: AgentScope
  events: CoreEventBus<CodeyCoreEvent<T>>
  artifacts: ArtifactRegistry
  orchestrator: AgentOrchestrator<T>
  remaining: AgentRuntime['remaining']
  tokensRemaining: AgentRuntime['tokensRemaining']
  snapshots: AgentRuntime['snapshots']
  spawn: AgentRuntime['spawn']
  cancel: AgentRuntime['cancel']
  finish: AgentRuntime['finish']
  createTaskScheduler<V>(options?: TaskSchedulerOptions): TaskScheduler<V>
}>

/** Unified run-scoped entry point for runtime, task, event, artifact, and orchestration services. */
export function createCodeyKernel<T>(options: CodeyKernelOptions<T>): CodeyKernel<T> {
  const agents = createAgentRuntime(options.agent)
  const events = createCoreEventBus<CodeyCoreEvent<T>>(options.now)
  const artifacts = createArtifactRegistry()
  const makeScheduler = <V>(schedulerOptions: TaskSchedulerOptions = {}): TaskScheduler<V> => createTaskScheduler<V>({
    ...schedulerOptions,
    artifactRegistry: artifacts,
    onEvent: event => {
      try { schedulerOptions.onEvent?.(event) } catch { /* Observability cannot corrupt task execution. */ }
      void events.publish({ type: 'task-scheduler', event }).catch(() => undefined)
    },
  })
  const orchestrator = createAgentOrchestrator<T>({
    runtime: agents,
    events,
    createScheduler: makeScheduler,
    childTools: options.childTools,
    maxConcurrency: options.maxConcurrency,
  })
  return Object.freeze({
    agents,
    root: agents.root,
    events,
    artifacts,
    orchestrator,
    remaining: agents.remaining,
    tokensRemaining: agents.tokensRemaining,
    snapshots: agents.snapshots,
    spawn: agents.spawn,
    cancel: agents.cancel,
    finish: agents.finish,
    createTaskScheduler: makeScheduler,
  })
}

export type { TaskSchedulerEvent }