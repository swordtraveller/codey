import { agentStates, type AgentState } from './agent-state'
import type { TaskRunAcceptanceReview } from './task-run'

export type ParallelAgentAcceptanceReview = Pick<TaskRunAcceptanceReview, 'decision' | 'rationale' | 'feedback'>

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
}
export type ParallelAgentsViewData = { id: string; agents: ParallelAgentView[]; revision: number; finished: boolean }

/** Pending inputs can open a live view; malformed or failed outputs keep the generic card. */
export function parseParallelAgentsView(input: ParallelAgentsViewInput): ParallelAgentsViewData | null {
  try {
    if (!input || typeof input.id !== 'string' || !input.id || typeof input.parameters !== 'string' || input.resultError) return null
    const args = JSON.parse(input.parameters)
    const tasks = args?.tasks
    if (!args || Object.keys(args).length !== 1 || !Array.isArray(tasks) || tasks.length < 1 || tasks.length > 3
      || !tasks.every((task: unknown) => typeof task === 'string' && task.trim().length > 0 && task.length <= 2000)) return null
    if (input.result === undefined) return {
      id: input.id, revision: 0, finished: false,
      agents: tasks.map((task: string, index: number) => ({ index, task, agentId: '', state: 'pending', truncated: false })),
    }
    if (typeof input.result !== 'string') return null
    const output = JSON.parse(input.result)
    if (typeof output?.success !== 'boolean' || !Array.isArray(output.results) || output.results.length !== tasks.length) return null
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
      seen.add(item.index)
      agents.push({ index: item.index, task: tasks[item.index], agentId: item.agentId,
        ...(item.taskId ? { taskId: item.taskId } : {}), ...(item.reportId ? { reportId: item.reportId } : {}),
        ...(item.artifactId ? { artifactId: item.artifactId } : {}), state: item.state,
        report: item.report, error: item.error, truncated: item.truncated === true,
        ...(item.acceptanceReview ? { acceptanceReview: {
          decision: item.acceptanceReview.decision, rationale: item.acceptanceReview.rationale,
          ...(item.acceptanceReview.feedback !== undefined ? { feedback: item.acceptanceReview.feedback } : {}),
        } } : {}),
        ...(item.acceptanceRetrying === true ? { acceptanceRetrying: true } : {}) })
    }
    return { id: input.id, agents: agents.sort((a, b) => a.index - b.index), revision: 1, finished: true }
  } catch { return null }
}
