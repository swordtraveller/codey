import { agentStates, type AgentState } from './agent-state'
import type { TaskRunAcceptanceReview } from './task-run'

export type ParallelAgentAcceptanceReview = Pick<TaskRunAcceptanceReview, 'decision' | 'rationale' | 'feedback'>
export type ParallelAgentWorkspaceStatus = 'active' | 'applied' | 'discarded' | 'unavailable'

export type ParallelAgentsViewInput = { id: string; runId?: string; parameters: string; result?: string; resultError?: boolean }
export type ParallelAgentView = {
  index: number
  task: string
  agentId: string
  taskId?: string
  reportId?: string
  artifactId?: string
  state: AgentState | 'pending'
  report?: string
  error?: string
  truncated: boolean
  acceptanceReview?: ParallelAgentAcceptanceReview
  acceptanceRetrying?: boolean
  workspaceId?: string
  workspaceStatus?: ParallelAgentWorkspaceStatus
  changedFiles?: string[]
  workspaceDiff?: string
}
export type ParallelAgentsViewData = {
  id: string
  agents: ParallelAgentView[]
  revision: number
  finished: boolean
  workspaceMode?: 'read-only' | 'isolated'
}

const workspaceStatuses: readonly ParallelAgentWorkspaceStatus[] = ['active', 'applied', 'discarded', 'unavailable']
const maxWorkspaceFiles = 200
const maxWorkspacePathLength = 500
const maxWorkspaceDiffLength = 12_000

function parseWorkspace(value: unknown): {
  workspaceId: string
  workspaceStatus: ParallelAgentWorkspaceStatus
  changedFiles: string[]
  workspaceDiff?: string
} | null {
  if (!value || typeof value !== 'object') return null
  const workspace = value as Record<string, unknown>
  if (typeof workspace.workspaceId !== 'string' || !workspace.workspaceId.trim() ||
      typeof workspace.taskId !== 'string' || !workspace.taskId.trim() ||
      !workspaceStatuses.includes(workspace.status as ParallelAgentWorkspaceStatus) ||
      !Array.isArray(workspace.changedFiles) || workspace.changedFiles.length > maxWorkspaceFiles ||
      workspace.changedFiles.some((path) => typeof path !== 'string' || !path || path.length > maxWorkspacePathLength) ||
      typeof workspace.baseHead !== 'string' || !/^[0-9a-f]{40}$/i.test(workspace.baseHead)) return null
  if (workspace.diff !== undefined && (typeof workspace.diff !== 'string' || workspace.diff.length > maxWorkspaceDiffLength)) return null
  return {
    workspaceId: workspace.workspaceId,
    workspaceStatus: workspace.status as ParallelAgentWorkspaceStatus,
    changedFiles: workspace.changedFiles as string[],
    ...(typeof workspace.diff === 'string' ? { workspaceDiff: workspace.diff } : {}),
  }
}

/** Pending inputs can open a live view; malformed or failed outputs keep the generic card. */
export function parseParallelAgentsView(input: ParallelAgentsViewInput): ParallelAgentsViewData | null {
  try {
    if (!input || typeof input.id !== 'string' || !input.id || typeof input.parameters !== 'string' || (input.resultError && input.result === undefined)) return null
    const args = JSON.parse(input.parameters)
    const tasks = args?.tasks
    const workspaceMode = args?.workspace_mode ?? 'read-only'
    if (!args || Object.keys(args).some((key) => !['tasks', 'workspace_mode'].includes(key)) ||
        (workspaceMode !== 'read-only' && workspaceMode !== 'isolated') ||
        !Array.isArray(tasks) || tasks.length < 1 || tasks.length > 3 ||
        !tasks.every((task: unknown) => typeof task === 'string' && task.trim().length > 0 && task.length <= 2000)) return null
    if (input.result === undefined) return {
      id: input.id, revision: 0, finished: false, workspaceMode,
      agents: tasks.map((task: string, index: number) => ({ index, task, agentId: '', state: 'pending', truncated: false })),
    }
    if (typeof input.result !== 'string') return null
    const output = JSON.parse(input.result)
    if (typeof output?.success !== 'boolean' || !Array.isArray(output.results) || output.results.length !== tasks.length) return null
    // A partially failed isolated batch still has changes to inspect.
    if (input.resultError && (workspaceMode !== 'isolated' || output.success)) return null
    if (output.workspace_mode !== undefined && output.workspace_mode !== workspaceMode) return null
    const seen = new Set<number>()
    const agents: ParallelAgentView[] = []
    for (const item of output.results) {
      if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= tasks.length || seen.has(item.index)
        || typeof item.agentId !== 'string' || !item.agentId
        || !agentStates.includes(item.state) || item.state === 'running'
        || (item.taskId !== undefined && typeof item.taskId !== 'string')
        || (item.reportId !== undefined && typeof item.reportId !== 'string')
        || (item.artifactId !== undefined && typeof item.artifactId !== 'string')
        || (item.report !== undefined && typeof item.report !== 'string')
        || (item.error !== undefined && typeof item.error !== 'string')
        || (item.truncated !== undefined && typeof item.truncated !== 'boolean')
        || (item.acceptanceRetrying !== undefined && typeof item.acceptanceRetrying !== 'boolean')) return null
      if (item.acceptanceReview !== undefined) {
        const review = item.acceptanceReview
        if (!review || typeof review !== 'object' || !['pass', 'revise', 'human_review'].includes(review.decision)
          || typeof review.rationale !== 'string' || !review.rationale.trim()
          || (review.feedback !== undefined && typeof review.feedback !== 'string')
          || (review.decision === 'revise' && (typeof review.feedback !== 'string' || !review.feedback.trim()))) return null
      }
      const workspace = item.workspace === undefined ? undefined : parseWorkspace(item.workspace)
      if (item.workspace !== undefined && (!workspace || workspaceMode !== 'isolated' ||
          (item.taskId !== undefined && item.workspace.taskId !== item.taskId))) return null
      seen.add(item.index)
      agents.push({ index: item.index, task: tasks[item.index], agentId: item.agentId,
        ...(item.taskId ? { taskId: item.taskId } : {}), ...(item.reportId ? { reportId: item.reportId } : {}),
        ...(item.artifactId ? { artifactId: item.artifactId } : {}), state: item.state,
        report: item.report, error: item.error, truncated: item.truncated === true,
        ...(workspace ? { workspaceId: workspace.workspaceId, workspaceStatus: workspace.workspaceStatus,
          changedFiles: workspace.changedFiles, ...(workspace.workspaceDiff !== undefined ? { workspaceDiff: workspace.workspaceDiff } : {}) } : {}),
        ...(item.acceptanceReview ? { acceptanceReview: {
          decision: item.acceptanceReview.decision, rationale: item.acceptanceReview.rationale,
          ...(item.acceptanceReview.feedback !== undefined ? { feedback: item.acceptanceReview.feedback } : {}),
        } } : {}),
        ...(item.acceptanceRetrying === true ? { acceptanceRetrying: true } : {}) })
    }
    return { id: input.id, agents: agents.sort((a, b) => a.index - b.index), revision: 1, finished: true, workspaceMode }
  } catch { return null }
}