import type { AgentScope } from '../runtime/agent-runtime'
import type { TaskArtifactDraft } from '../artifact-registry'

export type AgentExecutionRequest<M> = Readonly<{
  agent: AgentScope
  task: string
  taskId: string
  toolCallId: string
  index: number
  attempt: number
  acceptanceFeedback?: string
  metadata: M
}>

export type AgentExecutionResult<T> = Readonly<{
  value: T
  success?: boolean
  error?: string
  artifacts?: readonly TaskArtifactDraft[]
}>

/** Host-provided execution port. Core owns admission/lifecycle; the host owns model and tools. */
export type AgentExecutionPort<M, T> = (request: AgentExecutionRequest<M>) => Promise<AgentExecutionResult<T>>
