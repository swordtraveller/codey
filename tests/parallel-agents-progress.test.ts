import { expect, it } from 'vitest'
import { ParallelAgentsProgressStore } from '../src/main/parallel-agents-progress'
import { parseParallelAgentsView } from '../src/shared/parallel-agents-view'

const pending = (id = 'call') => parseParallelAgentsView({ id, parameters: JSON.stringify({ tasks: ['Runtime', 'UI'] }) })!

it('updates a stable snapshot through partial results and termination without losing reports', () => {
  const store = new ParallelAgentsProgressStore()
  const snapshot = store.track('run', pending())
  expect(store.track('run', pending())).toBe(snapshot)
  store.update('run', 'call', 0, { agentId: 'a', state: 'running' })
  store.update('run', 'call', 1, { agentId: 'b', state: 'running' })
  store.update('run', 'call', 0, { state: 'completed', report: 'Preview', truncated: true })
  expect(snapshot).toMatchObject({ revision: 3, finished: false, agents: [{ state: 'completed', report: 'Preview' }, { state: 'running' }] })
  store.finish('run', 'call', 'parent_terminated')
  expect(snapshot).toMatchObject({ revision: 4, finished: true, agents: [{ state: 'completed', report: 'Preview', truncated: true }, { state: 'parent_terminated' }] })
  store.update('run', 'call', 1, { state: 'completed' })
  store.finish('run', 'call', 'failed')
  expect(snapshot.revision).toBe(4)
})

it('publishes revision state and replaces it with the final acceptance decision', () => {
  const store = new ParallelAgentsProgressStore()
  const snapshot = store.track('run', pending())
  store.update('run', 'call', 0, {
    state: 'running', acceptanceReview: { decision: 'revise', rationale: 'A required test is missing.', feedback: 'Add it.' }, acceptanceRetrying: true,
  })
  expect(snapshot.agents[0]).toMatchObject({ state: 'running', acceptanceRetrying: true, acceptanceReview: { decision: 'revise' } })
  store.update('run', 'call', 0, {
    state: 'running', acceptanceReview: undefined,
  })
  expect(snapshot.agents[0]).toMatchObject({ state: 'running', acceptanceRetrying: true })
  expect(snapshot.agents[0].acceptanceReview).toBeUndefined()
  store.update('run', 'call', 0, {
    state: 'completed', acceptanceReview: { decision: 'pass', rationale: 'The revised report satisfies the goal.' }, acceptanceRetrying: false,
  })
  expect(snapshot.agents[0]).toMatchObject({ state: 'completed', acceptanceRetrying: false, acceptanceReview: { decision: 'pass' } })
})

it('isolates reused provider call IDs across runs and never replaces historical results', () => {
  const store = new ParallelAgentsProgressStore()
  const first = store.track('run-1', pending())
  const second = store.track('run-2', pending())
  store.update('run-1', 'call', 0, { state: 'failed', error: 'First run only' })
  expect(second.agents[0].state).toBe('pending')
  expect(first.agents[0].error).toBe('First run only')
  const historical = { ...pending(), finished: true, revision: 1 }
  expect(store.track('run-1', historical)).toBe(historical)
  store.update('run-2', 'call', 0, { state: 'completed' })
  store.update('run-2', 'call', 1, { state: 'timeout' })
  expect(second.finished).toBe(true)
})

it('bounds completed retention while keeping active batches and open-window references', () => {
  const store = new ParallelAgentsProgressStore()
  const active = store.track('run', pending('active'))
  const old = store.track('run', pending('old'))
  store.finish('run', 'old', 'cancelled')
  for (let i = 0; i < 40; i++) {
    store.track('run', pending(String(i)))
    store.finish('run', String(i), 'failed')
  }
  expect(store.get('run', 'old')).toBeUndefined()
  expect(store.get('run', '7')).toBeUndefined()
  expect(store.get('run', '8')).toBeDefined()
  expect(store.get('run', 'active')).toBe(active)
  expect(old.finished).toBe(true)
  expect(old.agents.every(agent => agent.state === 'cancelled')).toBe(true)
})


it('revises pending arguments without detaching viewers, then freezes tasks once execution starts', () => {
  const store = new ParallelAgentsProgressStore()
  const original = store.track('run', pending())
  const revised = parseParallelAgentsView({ id: 'call', parameters: JSON.stringify({ tasks: ['Updated runtime', 'UI', 'Tests'] }) })!
  expect(store.track('run', revised)).toBe(original)
  expect(original).toMatchObject({ revision: 1, agents: [{ task: 'Updated runtime' }, { task: 'UI' }, { task: 'Tests' }] })
  store.update('run', 'call', 0, { state: 'running' })
  store.track('run', pending())
  expect(original.agents.map(agent => agent.task)).toEqual(['Updated runtime', 'UI', 'Tests'])
  store.finish('run', 'call', 'failed')
  const retry = store.track('run', pending())
  expect(retry).not.toBe(original)
  expect(retry).toMatchObject({ revision: original.revision + 1, finished: false, agents: [{ state: 'pending' }, { state: 'pending' }] })
  store.update('run', 'call', 0, { state: 'running' })
  expect(original.finished).toBe(true)
  expect(original.agents.every(agent => agent.state === 'failed')).toBe(true)
})

it('revises a pending snapshot when a saved Agent profile or inferred workspace mode changes', () => {
  const store = new ParallelAgentsProgressStore()
  const first = store.track('run', { ...pending(), agentProfileId: 'review', agentProfileName: 'Reviewer' })
  const revised = { ...pending(), agentProfileId: 'implement', agentProfileName: 'Implementer', workspaceMode: 'isolated' as const }
  expect(store.track('run', revised)).toBe(first)
  expect(first).toMatchObject({ revision: 1, agentProfileId: 'implement', agentProfileName: 'Implementer', workspaceMode: 'isolated' })
})

it('updates only the original workspace after completion and call ID reuse', () => {
  const store = new ParallelAgentsProgressStore()
  const first = store.track('run', pending())
  expect(store.track('run', { ...pending(), workspaceMode: 'isolated' })).toBe(first)
  expect(first.workspaceMode).toBe('isolated')
  store.update('run', 'call', 0, { state: 'completed', workspaceId: 'left', workspaceStatus: 'active' })
  store.finish('run', 'call', 'failed')
  const retry = store.track('run', pending())
  const update = { workspaceStatus: 'applied' as const, changedFiles: ['left.ts'] }
  store.updateWorkspace(first, 0, { workspaceId: 'other', ...update })
  expect(first.agents[0].workspaceStatus).toBe('active')
  store.updateWorkspace(first, 0, { workspaceId: 'left', ...update })
  expect(first.agents[0]).toMatchObject(update)
  expect(retry.agents[0].workspaceStatus).toBeUndefined()
})
