import { agentStates, type AgentState } from './agent-state'
import { isModelUsage, type ModelUsage } from './model-usage'
import { isDagSnapshot, type DagSnapshot } from './dag'
import { isTodoSnapshot, type TodoSnapshot } from './todo'
import { taskStates, type TaskState } from './task-state'

const modelCallPurposes = ['audit', 'acceptance'] as const

export type TaskRunAcceptanceReview = Readonly<{
  decision: 'pass' | 'revise' | 'human_review'
  rationale: string
  evidence: readonly Readonly<{ source: 'task-result' | 'artifact'; detail: string; artifactId?: string }>[]
  risks: readonly string[]
  feedback?: string
}>

/** Run is an execution attempt; a normal end does not assert that the user's goal was verified. */
export type TaskRunStatus = 'running' | 'normal' | 'failed' | 'stopped' | 'observationPaused'
export type RunEventPayload = { agentId?: string } & (
  | { type: 'subagent'; agentId: string; parentAgentId: string; toolCallId: string; index: number; state: AgentState; report?: string; previewTruncated?: boolean; error?: string; taskId?: string; reportId?: string; artifactId?: string; acceptanceReview?: TaskRunAcceptanceReview; acceptanceRetrying?: boolean }
  | { type: 'task'; taskId: string; parentTaskId?: string; label?: string; state: TaskState; attempt: number; artifactIds: readonly string[]; error?: string; report?: string }
  | { type: 'artifact'; taskId: string; artifactId: string; artifactType: string; summary: string; evidence?: readonly string[]; affectedFiles?: readonly string[]; confidence?: number; validationStatus?: string }
  | { type: 'run-started'; userMessageId: string; taskId: string; continuedFromRunId?: string; tokenLimit?: number }
  | { type: 'run-finished'; status: Exclude<TaskRunStatus, 'running'>; error?: string }
  | {
    type: 'model-call'
    callId: string
    phase: 'started' | 'finished' | 'failed'
    /** Actual provider model identifier; retained for compatibility with v1 journals. */
    model: string
    /** ModelDefinition model name, independent of provider. */
    modelName?: string
    /** Display name of the configured provider-specific model link. */
    modelLabel?: string
    /** Stable configured ModelLink identifier. */
    modelId?: string
    provider?: string
    providerId?: string
    requestIndex: number
    attempt?: number
    reason?: string
    durationMs?: number
    firstTokenMs?: number
    usage?: ModelUsage
    purpose?: (typeof modelCallPurposes)[number]
    reservedTokens?: number
  }
  | { type: 'tool-call'; toolCallId: string; name: string; path?: string; phase: 'started' | 'finished'; failed?: boolean; cancelled?: boolean }
  | { type: 'approval'; toolCallId: string; stage: string; outcome: string; detail?: string }
  | { type: 'validation'; toolCallId: string; status: string }
  | { type: 'dag-snapshot'; toolCallId: string; taskId: string; snapshot: DagSnapshot }
  | { type: 'todo-snapshot'; toolCallId: string; taskId: string; snapshot: TodoSnapshot }
)

export type TaskRunEvent = RunEventPayload & {
  version: 1
  id: string
  runId: string
  sequence: number // monotonically increasing per conversation journal
  at: string
}

/** Reject incompatible or damaged records before they can become authoritative state. */
export function isTaskRunEvent(value: unknown): value is TaskRunEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  const text = (key: string): boolean => typeof event[key] === 'string' && (event[key] as string).length > 0
  const optionalText = (key: string): boolean => event[key] === undefined || typeof event[key] === 'string'
  const optionalCount = (key: string): boolean => event[key] === undefined || (Number.isSafeInteger(event[key]) && Number(event[key]) >= 0)
  const stringArray = (key: string): boolean => Array.isArray(event[key]) && (event[key] as unknown[]).every(item => typeof item === 'string')
  const optionalStringArray = (key: string): boolean => event[key] === undefined || stringArray(key)
  const acceptanceReview = (value: unknown): boolean => {
    if (value === undefined) return true
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const review = value as Record<string, unknown>
    const evidenceValid = Array.isArray(review.evidence) && review.evidence.length > 0 && review.evidence.every((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false
      const entry = item as Record<string, unknown>
      return typeof entry.detail === 'string' && Boolean(entry.detail.trim())
        && ((entry.source === 'task-result' && entry.artifactId === undefined)
          || (entry.source === 'artifact' && typeof entry.artifactId === 'string' && Boolean(entry.artifactId)))
    })
    const risksValid = Array.isArray(review.risks) && review.risks.every((risk: unknown) => typeof risk === 'string' && Boolean(risk.trim()))
    return ['pass', 'revise', 'human_review'].includes(String(review.decision))
      && typeof review.rationale === 'string' && Boolean(review.rationale.trim())
      && evidenceValid && risksValid
      && (review.feedback === undefined || typeof review.feedback === 'string')
      && (review.decision !== 'revise' || (typeof review.feedback === 'string' && Boolean(review.feedback.trim())))
  }
  if (event.version !== 1 || !Number.isInteger(event.sequence) || Number(event.sequence) < 1
    || !text('id') || !text('runId') || !text('at') || !Number.isFinite(Date.parse(String(event.at)))) return false
  if (event.agentId !== undefined && !text('agentId')) return false
  switch (event.type) {
    case 'subagent': return text('agentId') && text('parentAgentId') && text('toolCallId')
      && Number.isInteger(event.index) && Number(event.index) >= 0 && agentStates.includes(event.state as AgentState)
      && optionalText('report') && optionalText('error')
      && (event.previewTruncated === undefined || typeof event.previewTruncated === 'boolean')
      && optionalText('taskId') && optionalText('reportId') && optionalText('artifactId')
      && acceptanceReview(event.acceptanceReview)
      && (event.acceptanceRetrying === undefined || typeof event.acceptanceRetrying === 'boolean')
    case 'task': return text('taskId') && taskStates.includes(event.state as TaskState) && Number.isInteger(event.attempt) && Number(event.attempt) >= 0
      && stringArray('artifactIds') && optionalText('parentTaskId') && optionalText('label') && optionalText('error') && optionalText('report')
    case 'artifact': return text('taskId') && text('artifactId') && text('artifactType') && text('summary')
      && optionalStringArray('evidence') && optionalStringArray('affectedFiles')
      && (event.confidence === undefined || (typeof event.confidence === 'number' && Number.isFinite(event.confidence)))
      && optionalText('validationStatus')
    case 'run-started': return text('userMessageId') && text('taskId') && optionalText('continuedFromRunId') && optionalCount('tokenLimit')
    case 'run-finished': return ['normal', 'failed', 'stopped', 'observationPaused'].includes(String(event.status)) && optionalText('error')
    case 'model-call': return text('callId') && text('model') && Number.isInteger(event.requestIndex)
      && ['started', 'finished', 'failed'].includes(String(event.phase)) && optionalText('reason') && optionalText('provider')
      && optionalText('modelName') && optionalText('modelLabel') && optionalText('modelId') && optionalText('providerId')
      && optionalCount('reservedTokens') && (event.purpose === undefined || modelCallPurposes.some(purpose => event.purpose === purpose))
      && (event.usage === undefined || isModelUsage(event.usage))
      && (event.attempt === undefined || (Number.isInteger(event.attempt) && Number(event.attempt) > 0))
      && (event.durationMs === undefined || (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs >= 0))
      && (event.firstTokenMs === undefined || (typeof event.firstTokenMs === 'number' && Number.isFinite(event.firstTokenMs) && event.firstTokenMs >= 0))
    case 'tool-call': return text('toolCallId') && text('name') && optionalText('path') && ['started', 'finished'].includes(String(event.phase))
      && (event.failed === undefined || typeof event.failed === 'boolean')
      && (event.cancelled === undefined || typeof event.cancelled === 'boolean')
    case 'approval': return text('toolCallId') && text('stage') && text('outcome') && optionalText('detail')
    case 'validation': return text('toolCallId') && text('status')
    case 'dag-snapshot': return text('toolCallId') && text('taskId') && isDagSnapshot(event.snapshot)
    case 'todo-snapshot': return text('toolCallId') && text('taskId') && isTodoSnapshot(event.snapshot)
    default: return false
  }
}
