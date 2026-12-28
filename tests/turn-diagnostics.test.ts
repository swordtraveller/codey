import { describe, expect, it } from 'vitest'
import { observationModelMs, turnTokenUsage } from '../src/shared/conversation-turn'
import { isTaskRunEvent, type RunEventPayload, type TaskRunEvent } from '../src/shared/task-run'
import { turnDiagnostics } from '../src/shared/turn-diagnostics'

function journal(...events: RunEventPayload[]): TaskRunEvent[] {
  return events.map((event, i) => ({ ...event, version: 1, id: String(i), runId: 'run', sequence: i + 1,
    at: new Date(i * 1000).toISOString() }))
}
const start = { type: 'run-started', taskId: 'task', userMessageId: 'user' } as const
const child = { type: 'subagent', parentAgentId: 'p', toolCallId: 'batch', index: 0, agentId: 'a' } as const
const call = { type: 'model-call', model: 'm', requestIndex: 0, callId: 'call', phase: 'finished' } as const
const tool = { type: 'tool-call', name: 'file_read', toolCallId: 'reused', phase: 'started' } as const

describe('turn diagnostics', () => {
  it('distinguishes no model requests on pause from missing provider usage', () => {
    const events = journal(start, { type: 'run-finished', status: 'observationPaused' })
    expect(events.every(isTaskRunEvent)).toBe(true)
    expect(turnTokenUsage(events, 'run', true)).toEqual({ totalTokens: 0, partial: false })
    expect(turnTokenUsage(events, 'run')).toBeUndefined()
    expect(turnTokenUsage(journal(start, call), 'run', true)).toBeUndefined()
    const header = turnDiagnostics(events, 'run')!.header.join('\n')
    expect(header).toContain('"state":"observationPaused"')
    expect(header.match(/"totalTokens":0/g)).toHaveLength(2)
    expect(observationModelMs(events, 'run')).toBe(0)
    expect(observationModelMs(journal(start, call), 'run')).toBeUndefined()
    expect(observationModelMs(journal(start, { ...call, phase: 'started' },
      { ...call, phase: 'failed', durationMs: 15 }, { ...call, callId: 'retry', durationMs: 200 }), 'run')).toBe(215)
  })
  it('separates logical requests, attempts and audits, and reconciles incomplete usage across overlapping agents', () => {
    const events = journal(
      { ...start, agentId: 'p', tokenLimit: 1000 },
      { ...child, state: 'running' },
      { ...child, index: 1, agentId: 'b', state: 'running' },
      { ...call, agentId: 'a', phase: 'started', reservedTokens: 300 },
      { ...call, agentId: 'a', phase: 'failed', reservedTokens: 300 },
      { ...call, agentId: 'a', attempt: 2, callId: 'retry', usage: { source: 'provider', inputTokens: 40,
        outputTokens: 10, cachedInputTokens: 25, reasoningOutputTokens: 5 } },
      { ...tool, agentId: 'a', path: 'file.ts' },
      { ...child, state: 'completed', report: 'saved before cancellation' },
      { ...child, index: 1, agentId: 'b', state: 'parent_terminated' },
      { ...tool, agentId: 'p' },
      { ...call, agentId: 'p', callId: 'audit', purpose: 'audit', usage: { source: 'provider', totalTokens: 20 } },
      { ...tool, agentId: 'p' },
      { ...call, agentId: 'p', callId: 'ongoing', phase: 'started', reservedTokens: 100 },
      { type: 'run-finished', status: 'stopped', agentId: 'p' },
    )
    events.push({ ...events[0], runId: 'other', agentId: 'unrelated' })
    const result = turnDiagnostics(events, 'run')!
    const rows = (name: string) => result.header.filter(line => line.startsWith(`# ${name}: `))
      .map(line => JSON.parse(line.slice(line.indexOf(': ') + 2)))
    expect(rows('turn.max_concurrent_children')).toEqual([2])
    expect(rows('turn.usage')[0]).toMatchObject({ calls: 4, totalTokens: 70, missingTotals: 2 })
    expect(turnTokenUsage(events, 'run')).toEqual({ totalTokens: 70, partial: true })
    expect(rows('turn.budget')[0]).toEqual({ limit: 1000, retainedWithoutUsage: 400, remaining: 530 })
    expect(rows('agent')).toMatchObject([
      { id: 'p', requests: 1, calls: 2, tools: 2, audits: 1, durationMs: 13000 },
      { id: 'a', requests: 1, calls: 2, tools: 1, audits: 0, durationMs: 6000, totalTokens: 50, cachedInputTokens: 25 },
      { id: 'b', state: 'parent_terminated', durationMs: 6000, totalTokens: null },
    ])
    expect(result.rootTools).toEqual([9, 11].map(i => ({ id: 'reused', at: events[i].at })))
    expect(result.timeline.join(' ')).toContain('file.ts')
    expect(result.reports).toContain('saved before cancellation')
  })

  it('accepts legacy runs without agent IDs or token limits and never fabricates missing turns', () => {
    const events = journal(start, tool, { type: 'run-finished', status: 'normal' })
    expect(turnDiagnostics(events, 'missing')).toBeUndefined()
    expect(turnDiagnostics(events.slice(1), 'run')).toBeUndefined()
    const result = turnDiagnostics(events, 'run')!
    expect(result.header).toContain('# turn.agents: 1')
    expect(result.header.join(' ')).not.toContain('turn.budget')
    expect(result.rootTools).toEqual([{ id: 'reused', at: events[1].at }])
  })
})
