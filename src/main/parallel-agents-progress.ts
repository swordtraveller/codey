import type { AgentState } from '../shared/agent-state'
import type { ParallelAgentView, ParallelAgentsViewData } from '../shared/parallel-agents-view'

/** Main-process snapshots only. No timers, disk reads or renderer traffic on agent events. */
export class ParallelAgentsProgressStore {
  private batches = new Map<string, ParallelAgentsViewData>()
  private readonly retainedCompleted = 32

  track(runId: string, snapshot: ParallelAgentsViewData): ParallelAgentsViewData {
    if (snapshot.finished) return snapshot
    const key = JSON.stringify([runId, snapshot.id])
    const existing = this.batches.get(key)
    if (existing && !existing.finished) {
      // Streaming providers can revise arguments before execution. Keep open viewers
      // attached to the same object, with a new revision for the revised task list.
      if (existing.agents.every(agent => agent.state === 'pending') &&
          (existing.workspaceMode !== snapshot.workspaceMode || existing.agentProfileId !== snapshot.agentProfileId ||
            existing.agentProfileName !== snapshot.agentProfileName ||
            JSON.stringify(existing.agents.map(agent => agent.task)) !== JSON.stringify(snapshot.agents.map(agent => agent.task)))) {
        existing.workspaceMode = snapshot.workspaceMode
        existing.agentProfileId = snapshot.agentProfileId
        existing.agentProfileName = snapshot.agentProfileName
        existing.agents = snapshot.agents
        existing.revision++
      }
      return existing
    }
    // A provider retry can reuse an ID. Preserve the old viewer object and give
    // the new attempt a distinct version for card polling.
    if (existing) snapshot.revision = existing.revision + 1
    this.batches.set(key, snapshot)
    return snapshot
  }

  get(runId: string, id: string): ParallelAgentsViewData | undefined { return this.batches.get(JSON.stringify([runId, id])) }

  update(runId: string, id: string, index: number, update: Partial<Omit<ParallelAgentView, 'index' | 'task'>>): void {
    const batch = this.get(runId, id)
    if (!batch || batch.finished || !batch.agents[index]) return
    batch.agents[index] = { ...batch.agents[index], ...update }
    batch.revision++
    batch.finished = batch.agents.every((agent) => agent.state !== 'pending' && agent.state !== 'running')
    if (batch.finished) this.prune()
  }

  // A finished task can still have an outstanding change set. Keep the original
  // viewer, even if the provider has since reused the tool call ID.
  updateWorkspace(batch: ParallelAgentsViewData, index: number, update: {
    workspaceId: string
    workspaceStatus: NonNullable<ParallelAgentView['workspaceStatus']>
    changedFiles: string[]
    workspaceDiff?: string
  }): void {
    const agent = batch.agents[index]
    if (!agent || agent.workspaceId !== update.workspaceId) return
    agent.workspaceStatus = update.workspaceStatus
    agent.changedFiles = update.changedFiles
    if (update.workspaceDiff !== undefined) agent.workspaceDiff = update.workspaceDiff
    batch.revision++
  }

  finish(runId: string, id: string, state: Exclude<AgentState, 'running' | 'completed'>): void {
    const batch = this.get(runId, id)
    if (!batch || batch.finished) return
    batch.agents = batch.agents.map((agent) => agent.state === 'pending' || agent.state === 'running' ? { ...agent, state } : agent)
    batch.revision++
    batch.finished = true
    this.prune()
  }

  private prune(): void {
    const completed = [...this.batches.entries()].filter(([, batch]) => batch.finished)
    for (const [key] of completed.slice(0, -this.retainedCompleted)) this.batches.delete(key)
  }
}

export const parallelAgentsProgress = new ParallelAgentsProgressStore()
