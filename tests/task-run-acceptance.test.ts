import { describe, expect, it } from 'vitest'
import { isTaskRunEvent } from '../src/shared/task-run'

const review = {
  decision: 'revise',
  rationale: 'A required test is missing.',
  evidence: [{ source: 'task-result', detail: 'Reviewed the completed report.' }],
  risks: ['The change is not yet covered by integration tests.'],
  feedback: 'Add an integration test and rerun the suite.',
} as const

const event = (overrides: Record<string, unknown> = {}) => ({
  type: 'subagent', version: 1, id: 'event-1', runId: 'run-1', sequence: 1,
  at: '2026-12-24T18:00:00.000Z', agentId: 'agent-1', parentAgentId: 'agent-root',
  toolCallId: 'batch-1', index: 0, state: 'running', acceptanceReview: review,
  acceptanceRetrying: true, ...overrides,
})

describe('TaskRun acceptance event validation', () => {
  it('recognizes only supported model call purposes, including failed acceptance attempts', () => {
    const call = {
      type: 'model-call', version: 1, id: 'event-1', runId: 'run-1', sequence: 1,
      at: '2026-12-24T18:00:00.000Z', callId: 'call-1', model: 'reviewer', requestIndex: 1, phase: 'failed',
    }
    expect(isTaskRunEvent(call)).toBe(true)
    expect(isTaskRunEvent({ ...call, purpose: 'audit' })).toBe(true)
    expect(isTaskRunEvent({ ...call, purpose: 'acceptance' })).toBe(true)
    expect(isTaskRunEvent({ ...call, purpose: 'unknown' })).toBe(false)
  })

  it('accepts a revision event with bounded retry state and evidence', () => {
    expect(isTaskRunEvent(event())).toBe(true)
  })

  it('rejects malformed decisions, evidence, feedback, and retry markers', () => {
    for (const value of [
      event({ acceptanceReview: { ...review, decision: 'approve' } }),
      event({ acceptanceReview: { ...review, evidence: [] } }),
      event({ acceptanceReview: { ...review, evidence: [{ source: 'artifact', detail: 'missing id' }] } }),
      event({ acceptanceReview: { ...review, feedback: '  ' } }),
      event({ acceptanceRetrying: 'yes' }),
    ]) expect(isTaskRunEvent(value)).toBe(false)
  })
})