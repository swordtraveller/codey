import { describe, expect, it } from 'vitest'
import { parseParallelAgentsView, type ParallelAgentsViewInput } from '../src/shared/parallel-agents-view'

const result = (index: number, state = 'completed'): Record<string, any> => ({ index, agentId: `agent-${index}`, state, report: `Report ${index}` })
const input = (results = [result(0), result(1)], tasks = ['Inspect runtime', 'Inspect UI']): ParallelAgentsViewInput => ({
  id: 'batch-1', parameters: JSON.stringify({ tasks }),
  result: JSON.stringify({ success: results.every((item) => item.state === 'completed'), results }),
})

describe('parallel agent result snapshots', () => {
  it('matches results to tasks by index, restores input order and preserves report text', () => {
    const value = input([result(1), { ...result(0), report: '<script>alert(1)</script>\n原始报告' }])
    expect(parseParallelAgentsView(value)?.agents).toEqual([
      { index: 0, task: 'Inspect runtime', agentId: 'agent-0', state: 'completed', report: '<script>alert(1)</script>\n原始报告', error: undefined, truncated: false },
      { index: 1, task: 'Inspect UI', agentId: 'agent-1', state: 'completed', report: 'Report 1', error: undefined, truncated: false },
    ])
  })
  it('preserves partial failures and truncation without losing successful reports', () => {
    const value = input()
    value.result = JSON.stringify({ success: false, results: [
      { ...result(0), truncated: true, next_offset: 2400 },
      { index: 1, agentId: 'agent-1', state: 'timeout', error: 'Child timed out' },
    ] })
    expect(parseParallelAgentsView(value)?.agents).toMatchObject([
      { state: 'completed', report: 'Report 0', truncated: true },
      { state: 'timeout', error: 'Child timed out', truncated: false },
    ])
  })
  it('preserves validated acceptance decisions and feedback', () => {
    const value = input([{ ...result(0), acceptanceReview: { decision: 'human_review', rationale: 'Deployment risk is unclear.', risks: ['Needs owner approval'], evidence: [{ source: 'task-result', detail: 'Report reviewed' }] } }, result(1)])
    expect(parseParallelAgentsView(value)?.agents[0].acceptanceReview).toEqual({ decision: 'human_review', rationale: 'Deployment risk is unclear.' })
    value.result = JSON.stringify({ success: true, results: [{ ...result(0), acceptanceReview: { decision: 'revise', rationale: 'Missing test', feedback: '' } }, result(1)] })
    expect(parseParallelAgentsView(value)).toBeNull()
  })
  it('rejects malformed and tool-error results so the original card remains available', () => {
    for (const value of [
      { ...input(), result: 'not json' },
      { ...input(), parameters: 'null' }, { ...input(), result: 'null' },
      { ...input(), resultError: true }, { ...input(), id: '' },
      input([result(0)], ['']), input([result(0)], []),
      input([result(0), result(0)]), input([result(0), result(2)]),
      input([result(0)]), input([result(0, 'running'), result(1)]),
      input([result(0, 'unknown'), result(1)]),
    ]) expect(parseParallelAgentsView(value)).toBeNull()
  })
  it('creates a pending snapshot for a live call and validates task limits', () => {
    expect(parseParallelAgentsView({ ...input(), result: undefined })).toMatchObject({
      revision: 0, finished: false, agents: [{ state: 'pending', agentId: '' }, { state: 'pending', agentId: '' }],
    })
    for (const tasks of [[], [' '], ['a'.repeat(2001)], ['a', 'b', 'c', 'd']]) {
      expect(parseParallelAgentsView({ id: 'call', parameters: JSON.stringify({ tasks }) })).toBeNull()
    }
    expect(parseParallelAgentsView({ id: 'call', parameters: JSON.stringify({ tasks: ['a'], extra: true }) })).toBeNull()
  })
  it('accepts valid agent profiles for pending and saved cards without exposing role instructions', () => {
    const profile = { id: 'r', name: 'Reviewer', instructions: 'Private guidance', tools: ['file_read'] }
    const parameters = JSON.stringify({ tasks: ['review'], agent_profile: profile })
    const pending = parseParallelAgentsView({ id: 'call', parameters })
    expect(pending).toMatchObject({ finished: false, agents: [{ task: 'review' }] })
    expect(JSON.stringify(pending)).not.toContain(profile.instructions)
    expect(parseParallelAgentsView({ ...input([result(0)]), parameters })?.finished).toBe(true)
    expect(parseParallelAgentsView({ id: 'call', parameters: JSON.stringify({ tasks: ['review'],
      agent_profile: { ...profile, tools: ['file_read', 'file_read'] } }) })).toBeNull()
  })
  it('restores saved isolated-role mode from the finalized result when arguments omit a mode', () => {
    const parameters = JSON.stringify({ tasks: ['Edit files'], agent_profile_id: 'isolated-role' })
    const value = parseParallelAgentsView({ id: 'call', parameters, result: JSON.stringify({
      success: true, workspace_mode: 'isolated', agent_profile_id: 'isolated-role', agent_profile_name: 'Implementer', results: [result(0)],
    }) })
    expect(value).toMatchObject({ workspaceMode: 'isolated', agentProfileId: 'isolated-role', agentProfileName: 'Implementer' })
  })

  it('accepts isolated workspace mode and validates workspace state', () => {
    const parameters = JSON.stringify({ tasks: ['Implement feature'], workspace_mode: 'isolated' })
    const workspace = {
      workspaceId: 'workspace-1', taskId: 'task-1', status: 'active', changedFiles: ['src/feature.ts'],
      baseHead: 'a'.repeat(40), diff: '--- a/src/feature.ts\n+++ b/src/feature.ts',
    }
    const pending = parseParallelAgentsView({ id: 'call', parameters })
    expect(pending).toMatchObject({ workspaceMode: 'isolated', finished: false })
    const value = parseParallelAgentsView({
      id: 'call', parameters,
      result: JSON.stringify({ workspace_mode: 'isolated', success: true, results: [{ ...result(0), workspace }] }),
    })
    expect(value?.agents[0]).toMatchObject({ workspaceId: 'workspace-1', workspaceStatus: 'active', changedFiles: ['src/feature.ts'], workspaceDiff: workspace.diff })

    const failed = { ...result(0, 'failed'), workspace }
    const partial = { id: 'call', parameters, resultError: true, result: JSON.stringify({ success: false, results: [failed] }) }
    expect(parseParallelAgentsView(partial)?.agents[0].workspaceStatus).toBe('active')
    expect(parseParallelAgentsView(input([failed], ['Read']))).toBeNull()
    expect(parseParallelAgentsView({ ...partial, result: JSON.stringify({ success: false, results: [{ ...failed, taskId: 'other' }] }) })).toBeNull()
    const invalid = { ...workspace, status: 'merged' }
    expect(parseParallelAgentsView({
      id: 'call', parameters,
      result: JSON.stringify({ success: true, results: [{ ...result(0), workspace: invalid }] }),
    })).toBeNull()
  })
  it('rejects non-text reports and invalid metadata at the IPC boundary', () => {
    for (const change of [{ report: {} }, { error: [] }, { truncated: 'yes' }, { agentId: null }, { index: 0.5 }]) {
      const value = input()
      value.result = JSON.stringify({ success: false, results: [{ ...result(0), ...change }, result(1)] })
      expect(parseParallelAgentsView(value)).toBeNull()
    }
  })
})
