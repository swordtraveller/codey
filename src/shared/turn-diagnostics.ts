import type { TaskRunEvent } from './task-run'
import { modelUsageTotal } from './model-usage'
import { addUsage, emptyUsageTotals } from './usage-analytics'

/** Derived only on explicit export. Keep full reports out of workspace snapshots and model history. */
export type TurnDiagnostics = {
  header: string[]
  timeline: string[]
  reports: string[]
  rootTools: { id: string; at: string }[]
}

export function turnDiagnostics(journal: readonly TaskRunEvent[], runId: string): TurnDiagnostics | undefined {
  const events = journal.filter(e => e.runId === runId)
  const start = events.find(e => e.type === 'run-started')
  if (!start) return undefined
  const completed = events.some(e => e.type === 'run-finished' && e.status === 'normal')
  const root = start.agentId ?? 'root'
  const calls = new Map<string, Extract<TaskRunEvent, { type: 'model-call' }>>()
  const active = new Set<string>()
  const agents = new Map<string, {
    id: string; parent?: string; start: string; end?: string; state: string; index?: number; toolCallId?: string
    requests: Set<number>; audits: number; tools: number; usage: ReturnType<typeof emptyUsageTotals>
    previewTruncated?: boolean; retained: number; missing: number
  }>()
  function register(id: string, at: string) {
    agents.set(id, { id, start: at, state: 'interrupted', requests: new Set(), audits: 0, tools: 0,
      usage: emptyUsageTotals(), retained: 0, missing: 0 })
    return agents.get(id)!
  }
  register(root, start.at)
  let peak = 0
  const timeline: string[] = []
  const reports: string[] = []
  const rootTools: TurnDiagnostics['rootTools'] = []
  for (const e of events) {
    const id = e.agentId ?? root
    const agent = agents.get(id) ?? register(id, e.at)
    const prefix = `# ${e.at} [${e.type}] ${id}`
    switch (e.type) {
      case 'run-finished':
        agent.state = e.status
        agent.end = e.at
        break
      case 'subagent':
        agent.parent = e.parentAgentId
        agent.index = e.index
        agent.toolCallId = e.toolCallId
        if (e.state === 'running') {
          active.add(id)
          peak = Math.max(peak, active.size)
        } else {
          active.delete(id)
          agent.state = e.state
          agent.end = e.at
          agent.previewTruncated = e.previewTruncated
          // On interruption the parent tool result may never have been delivered.
          if (e.report && (!completed || e.previewTruncated)) reports.push(`# agent.report: ${id} (${e.state})`, e.report)
        }
        timeline.push(`${prefix} ${e.state} ${JSON.stringify({ index: e.index, toolCallId: e.toolCallId, error: e.error })}`)
        break
      case 'model-call':
        calls.set(e.callId, e)
        timeline.push(`${prefix} ${e.phase} ${JSON.stringify({ callId: e.callId, model: e.model, purpose: e.purpose,
          request: e.purpose ? undefined : e.requestIndex + 1, attempt: e.attempt, durationMs: e.durationMs,
          usage: e.usage, reservedTokens: e.reservedTokens })}`)
        break
      case 'tool-call':
        if (e.phase === 'started') {
          agent.tools++
          if (id === root) rootTools.push({ id: e.toolCallId, at: e.at })
        }
        timeline.push(`${prefix} ${e.phase} ${JSON.stringify({ name: e.name, id: e.toolCallId, path: e.path, failed: e.failed, cancelled: e.cancelled })}`)
        break
    }
  }
  const totals = emptyUsageTotals()
  let retained = 0
  let missing = 0
  for (const call of calls.values()) {
    const agent = agents.get(call.agentId ?? root)!
    if (call.purpose === 'audit') agent.audits++
    else agent.requests.add(call.requestIndex)
    const usage = call.phase === 'started' ? undefined : call.usage
    addUsage(agent.usage, usage)
    addUsage(totals, usage)
    if (!usage || modelUsageTotal(usage) === undefined) {
      agent.missing++
      missing++
      agent.retained += call.reservedTokens ?? 0
      retained += call.reservedTokens ?? 0
    }
  }
  if (!calls.size && events.some(e => e.type === 'run-finished' && e.status === 'observationPaused')) {
    const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    Object.assign(totals, zero)
    Object.assign(agents.get(root)!.usage, zero)
  }
  const header = [
    `# turn.agents: ${agents.size}`, `# turn.children: ${agents.size - 1}`, `# turn.max_concurrent_children: ${peak}`,
    `# turn.usage: ${JSON.stringify({ ...totals, missingTotals: missing })}`,
  ]
  if (start.tokenLimit) header.push(`# turn.budget: ${JSON.stringify({ limit: start.tokenLimit, retainedWithoutUsage: retained,
    remaining: Math.max(0, start.tokenLimit - (totals.totalTokens ?? 0) - retained) })}`)
  for (const agent of agents.values()) {
    const { start: at, end, usage, requests, retained: held, missing: unknown, ...identity } = agent
    const durationMs = end ? Math.max(0, Date.parse(end) - Date.parse(at)) : null
    header.push(`# agent: ${JSON.stringify({ ...identity, durationMs, requests: requests.size, ...usage,
      missingTotals: unknown, retainedWithoutUsage: held })}`)
  }
  return { header, timeline, reports, rootTools }
}
