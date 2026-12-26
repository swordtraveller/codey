import { describe, expect, it, vi } from 'vitest'
import { createCoreEventBus } from '../src/core/events/core-event-bus'
import { createCodeyKernel } from '../src/core/kernel'

const runtime = (signal?: AbortSignal) => ({
  taskId: 'task-root', runId: 'run', signal,
  budget: { requests: 20, attempts: 20, toolCalls: 20, children: 8 },
  maxDepth: 1, timeoutMs: 60_000, tools: ['read'], delegableTools: ['read'],
})
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('Codey Core event bus', () => {
  it('serializes async observers, assigns monotonic sequence numbers, and isolates observer errors', async () => {
    const bus = createCoreEventBus<string>(() => 123)
    const seen: string[] = []
    const envelopes: number[] = []
    bus.subscribe(async envelope => {
      await wait(2)
      seen.push(envelope.event)
      envelopes.push(envelope.sequence)
    })
    bus.subscribe(() => { throw new Error('observer failure') })
    await Promise.all([bus.publish('one'), bus.publish('two'), bus.publish('three')])
    await bus.flush()
    expect(seen).toEqual(['one', 'two', 'three'])
    expect(envelopes).toEqual([1, 2, 3])
    expect(bus.lastSequence()).toBe(3)
  })

  it('can unsubscribe a listener without disturbing queued delivery', async () => {
    const bus = createCoreEventBus<number>()
    const seen: number[] = []
    const unsubscribe = bus.subscribe(({ event }) => { seen.push(event) })
    await bus.publish(1)
    unsubscribe()
    await bus.publish(2)
    expect(seen).toEqual([1])
  })
})

describe('Codey Kernel plain-Node integration', () => {
  it('attaches task profiles to child scopes and only narrows delegated tools', async () => {
    const kernel = createCodeyKernel<string>({
      agent: { ...runtime(), tools: ['read', 'search'], delegableTools: ['read', 'search'] },
      childTools: ['read', 'search'], maxConcurrency: 1,
    })
    const profile = { id: 'source-review', name: 'Source reviewer', instructions: 'Prefer source-backed evidence.', tools: ['read'] }
    let childScope: import('../src/core/runtime/agent-runtime').AgentScope | undefined
    const result = await kernel.orchestrator.runBatch({
      toolCallId: 'profiled', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['Review source'], taskIds: ['task-profiled'], timeoutMs: 10_000, metadata: undefined,
      childTools: ['read', 'search'], profiles: [profile],
      execute: ({ agent }) => {
        childScope = agent
        return Promise.resolve({ value: agent.profile?.name ?? 'missing' })
      },
    })
    expect(result.results[0].value?.value).toBe('Source reviewer')
    expect(childScope?.snapshot()).toMatchObject({ profileId: 'source-review', depthRemaining: 0 })
    expect(childScope?.allowsTool('read')).toBe(true)
    expect(childScope?.allowsTool('search')).toBe(false)
    expect(kernel.remaining().children).toBe(7)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('rejects invalid role profiles before consuming a child slot', () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    expect(() => kernel.spawn(kernel.root.agentId, {
      tools: ['read'], profile: { id: 'bad', name: 'Bad', instructions: 'Role', tools: ['read', 'read'] },
    })).toThrow('Invalid agent profile')
    expect(kernel.remaining().children).toBe(8)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('rejects an invalid profile batch before consuming child slots or starting tasks', async () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    await expect(kernel.orchestrator.runBatch({
      toolCallId: 'invalid-profile-batch', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['valid task', 'invalid profile task'], taskIds: ['task-valid', 'task-invalid'],
      timeoutMs: 10_000, metadata: undefined,
      profiles: [undefined, { id: 'bad', name: 'Bad', instructions: 'Role', tools: ['read', 'read'] }],
      execute: ({ task }) => Promise.resolve({ value: task }),
    })).rejects.toThrow('Invalid agent batch')
    expect(kernel.remaining().children).toBe(8)
    expect(kernel.snapshots()).toHaveLength(1)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('runs bounded independent tasks, shares artifacts, and emits ordered lifecycle events', async () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 2 })
    const events: string[] = []
    kernel.events.subscribe(({ event }) => {
      if (event.type === 'task-scheduler') {
        const taskEvent = event.event
        events.push(taskEvent.type === 'task-state' ? `${taskEvent.taskId}:${taskEvent.state}` : taskEvent.type)
      } else events.push(`${event.type}:${event.taskId}`)
    })
    let active = 0
    let peak = 0
    const batch = await kernel.orchestrator.runBatch({
      toolCallId: 'tool', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['alpha', 'beta', 'gamma'], taskIds: ['task-a', 'task-b', 'task-c'], timeoutMs: 10_000,
      concurrency: 2, metadata: undefined,
      execute: async ({ task }) => {
        active++
        peak = Math.max(peak, active)
        await wait(5)
        active--
        return { value: task, artifacts: [{ type: 'report', summary: task }] }
      },
    })
    await kernel.events.flush()
    expect(peak).toBe(2)
    expect(batch.execution).toEqual({ batch: 1, concurrentTasks: 2, previousTasks: 0 })
    expect(batch.results.map(result => result.value?.value)).toEqual(['alpha', 'beta', 'gamma'])
    expect(batch.results.map(result => result.state)).toEqual(['completed', 'completed', 'completed'])
    expect(kernel.artifacts.snapshot()).toHaveLength(3)
    expect(kernel.artifacts.snapshot().map(artifact => artifact.taskId)).toEqual(['task-a', 'task-b', 'task-c'])
    expect(events.indexOf('agent-started:task-a')).toBeLessThan(events.indexOf('agent-finished:task-a'))
    expect(events.indexOf('task-a:completed')).toBeGreaterThan(events.indexOf('agent-finished:task-a'))
    expect(kernel.snapshots()).toHaveLength(4)
  })

  it.each([1, 2])('lends waiting parent lanes without exceeding concurrency %i', async maxConcurrency => {
    const kernel = createCodeyKernel<string>({ agent: { ...runtime(), maxDepth: 2 }, childTools: ['read'], maxConcurrency })
    const branches = ['a', 'b'].slice(0, maxConcurrency)
    const common = { toolCallId: 'tool', timeoutMs: 10_000, metadata: undefined }
    let active = 0
    let peak = 0
    const lanes: number[] = []
    const result = await kernel.orchestrator.runBatch({
      ...common, parentAgentId: kernel.root.agentId, parentTaskId: 'task-root', tasks: branches, taskIds: branches,
      execute: async ({ agent, taskId }) => {
        const tasks = [taskId + '1', taskId + '2']
        const nested = { ...common, parentAgentId: agent.agentId, parentTaskId: taskId, tasks, taskIds: tasks }
        await expect(kernel.orchestrator.runBatch({ ...nested, parentTaskId: 'unrelated',
          execute: async () => ({ value: 'unreachable' }) })).rejects.toThrow('Invalid delegation parent')
        const batch = await kernel.orchestrator.runBatch({ ...nested,
          execute: async leaf => {
            peak = Math.max(peak, ++active)
            await expect(kernel.orchestrator.runBatch({ ...nested, parentAgentId: leaf.agent.agentId,
              parentTaskId: leaf.taskId, execute: async () => ({ value: 'unreachable' }) })).rejects.toThrow('depth exhausted')
            await wait(5)
            active--
            return { value: leaf.task }
          },
        })
        lanes.push(batch.execution.concurrentTasks)
        return { value: batch.results.map(item => item.value?.value).join(',') }
      },
    })
    expect(peak).toBe(maxConcurrency)
    expect(lanes).toEqual(branches.map(() => 1))
    expect(result.results.map(item => item.value?.value)).toEqual(branches.map(id => id + '1,' + id + '2'))
    expect(kernel.snapshots()).toHaveLength(1 + 3 * maxConcurrency)
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('cancels only the selected subtree and does not start its queued leaves', async () => {
    const kernel = createCodeyKernel<string>({ agent: { ...runtime(), maxDepth: 2 }, childTools: ['read'], maxConcurrency: 2 })
    const common = { toolCallId: 'tool', timeoutMs: 10_000, metadata: undefined }
    const leaves: string[] = []
    const result = await kernel.orchestrator.runBatch({
      ...common, parentAgentId: kernel.root.agentId, parentTaskId: 'task-root', tasks: ['a', 'b'], taskIds: ['a', 'b'],
      execute: async ({ agent, taskId }) => {
        if (taskId === 'b') { await wait(10); return { value: 'sibling' } }
        const batch = await kernel.orchestrator.runBatch({
          ...common, parentAgentId: agent.agentId, parentTaskId: taskId, tasks: ['one', 'two'], taskIds: ['one', 'two'],
          execute: async leaf => {
            leaves.push(leaf.taskId)
            kernel.cancel(agent.agentId)
            await wait(5)
            return { value: leaf.task }
          },
        })
        return { value: batch.results.map(item => item.state).join(',') }
      },
    })
    expect(leaves).toEqual(['one'])
    expect(result.results[0]).toMatchObject({ state: 'failed', value: { agentState: 'cancelled', value: 'cancelled,cancelled' } })
    expect(result.results[1]).toMatchObject({ state: 'completed', value: { value: 'sibling' } })
    expect(kernel.snapshots().at(-1)?.state).toBe('parent_terminated')
    kernel.finish(kernel.root.agentId, 'completed')
  })

  it('drains started execution ports and emits every terminal event after root cancellation', async () => {
    const controller = new AbortController()
    const kernel = createCodeyKernel<string>({ agent: runtime(controller.signal), childTools: ['read'], maxConcurrency: 2 })
    let started = 0
    const terminal: string[] = []
    kernel.events.subscribe(({ event }) => {
      if (event.type === 'agent-finished') terminal.push(event.taskId)
    })
    const pending = kernel.orchestrator.runBatch({
      toolCallId: 'tool', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['alpha', 'beta'], taskIds: ['task-a', 'task-b'], timeoutMs: 10_000,
      concurrency: 2, metadata: undefined,
      execute: ({ agent, task }) => new Promise(resolve => {
        started++
        agent.signal.addEventListener('abort', () => setTimeout(() => resolve({ value: task, success: false, error: 'cancelled' }), 10), { once: true })
      }),
    })
    await vi.waitFor(() => expect(started).toBe(2))
    controller.abort()
    const batch = await pending
    expect(batch.results).toHaveLength(2)
    expect(terminal).toEqual(['task-a', 'task-b'])
    expect(kernel.snapshots().slice(1).map(agent => agent.state)).toEqual(['parent_terminated', 'parent_terminated'])
  })

  it('keeps artifact identities unique across scheduler instances in one kernel', async () => {
    const kernel = createCodeyKernel({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    const first = kernel.createTaskScheduler<string>()
    first.add({ id: 'one' }, async context => {
      context.publishArtifact({ artifactId: 'shared', type: 'proof', summary: 'first' })
      return { value: 'ok' }
    })
    expect((await first.run())[0].state).toBe('completed')
    const second = kernel.createTaskScheduler<string>()
    second.add({ id: 'two' }, async context => {
      context.publishArtifact({ artifactId: 'shared', type: 'proof', summary: 'duplicate' })
      return { value: 'unreachable' }
    })
    expect((await second.run())[0]).toMatchObject({ state: 'failed', error: 'Duplicate artifact id: shared' })
    expect(kernel.artifacts.snapshot()).toHaveLength(1)
  })
})
describe('governed agent batches', () => {
  const evidence = [{ source: 'task-result', detail: 'Reviewed the completed task result.' }] as const

  it('waits for the revised executor and its terminal event when cancelled during revision', async () => {
    const controller = new AbortController()
    const kernel = createCodeyKernel<string>({ agent: runtime(controller.signal), childTools: ['read'], maxConcurrency: 1 })
    const finished: string[] = []
    kernel.events.subscribe(async ({ event }) => {
      if (event.type !== 'agent-finished') return
      await wait(2)
      finished.push(event.state)
    })
    const result = await kernel.orchestrator.runBatch({
      toolCallId: 'revision', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['review'], taskIds: ['review'], timeoutMs: 10_000, metadata: undefined,
      acceptance: { maxRevisionAttempts: 1, evaluate: () => ({
        decision: 'revise', rationale: 'Missing evidence.', feedback: 'Provide evidence.', evidence, risks: [],
      }) },
      execute: async ({ attempt }) => {
        if (attempt === 2) {
          controller.abort()
          await wait(10)
        }
        return { value: 'report' }
      },
    })
    expect(result.results[0]).toMatchObject({ state: 'cancelled', attempts: 2 })
    expect(finished).toEqual(['completed', 'parent_terminated'])
  })

  it('feeds bounded revision feedback into a new agent attempt and accepts the revised result', async () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    const feedback: Array<string | undefined> = []
    const lifecycle: unknown[] = []
    kernel.events.subscribe(({ event }) => { if (event.type === 'agent-finished') lifecycle.push(event) })
    const reviewDecisions = ['revise', 'pass'] as const
    let reviews = 0
    const batch = await kernel.orchestrator.runBatch({
      toolCallId: 'governed', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['Add a health endpoint'], taskIds: ['task-governed'], timeoutMs: 10_000, metadata: undefined,
      acceptance: {
        maxRevisionAttempts: 1,
        evaluate: () => ({
          decision: reviewDecisions[reviews++], rationale: 'Review against the task goal.', evidence, risks: [],
          ...(reviews === 1 ? { feedback: 'Add the missing integration test.' } : {}),
        }),
      },
      execute: ({ attempt, acceptanceFeedback }) => {
        feedback.push(acceptanceFeedback)
        return Promise.resolve({ value: `attempt-${attempt}` })
      },
    })
    expect(feedback).toEqual([undefined, 'Add the missing integration test.'])
    expect(batch.results[0]).toMatchObject({ state: 'completed', attempts: 2 })
    expect(batch.results[0].value).toMatchObject({
      value: 'attempt-2', acceptanceReview: { decision: 'pass' },
    })
    expect(lifecycle).toMatchObject([
      { state: 'completed', retrying: true, acceptanceReview: { decision: 'revise', feedback: 'Add the missing integration test.' } },
      { state: 'completed', acceptanceReview: { decision: 'pass' } },
    ])
    expect(lifecycle[1]).not.toHaveProperty('retrying')
  })

  it('surfaces human review without automatically retrying', async () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    let executions = 0
    const batch = await kernel.orchestrator.runBatch({
      toolCallId: 'governed', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['Review deployment'], taskIds: ['task-human-review'], timeoutMs: 10_000, metadata: undefined,
      acceptance: {
        maxRevisionAttempts: 2,
        evaluate: () => ({ decision: 'human_review', rationale: 'Deployment risk is unclear.', evidence, risks: ['Needs owner approval'] }),
      },
      execute: () => { executions++; return Promise.resolve({ value: 'ready' }) },
    })
    expect(executions).toBe(1)
    expect(batch.results[0]).toMatchObject({ state: 'failed', attempts: 1, error: 'Human review required: Deployment risk is unclear.' })
    expect(batch.results[0].value?.acceptanceReview?.decision).toBe('human_review')
  })

  it('stops after the configured revision budget and preserves the final review', async () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    const batch = await kernel.orchestrator.runBatch({
      toolCallId: 'governed', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['Implement endpoint'], taskIds: ['task-exhausted'], timeoutMs: 10_000, metadata: undefined,
      acceptance: {
        maxRevisionAttempts: 1,
        evaluate: () => ({ decision: 'revise', rationale: 'Required check is missing.', evidence, risks: [], feedback: 'Add the check.' }),
      },
      execute: ({ attempt }) => Promise.resolve({ value: `attempt-${attempt}` }),
    })
    expect(batch.results[0]).toMatchObject({ state: 'failed', attempts: 2 })
    expect(batch.results[0].value).toMatchObject({
      value: 'attempt-2', acceptanceReview: { decision: 'revise', feedback: 'Add the check.' },
    })
  })

  it('does not spend governance revision attempts retrying execution failures', async () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    let executions = 0
    let reviews = 0
    const batch = await kernel.orchestrator.runBatch({
      toolCallId: 'governed', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['Implement endpoint'], taskIds: ['task-execution-failed'], timeoutMs: 10_000, metadata: undefined,
      acceptance: {
        maxRevisionAttempts: 2,
        evaluate: () => { reviews++; return { decision: 'pass', rationale: 'ok', evidence, risks: [] } },
      },
      execute: () => { executions++; return Promise.resolve({ value: 'failed', success: false, error: 'build failed' }) },
    })
    expect(executions).toBe(1)
    expect(reviews).toBe(0)
    expect(batch.results[0]).toMatchObject({ state: 'failed', attempts: 1 })
  })


  it('preserves completed output and marks an evaluator error for human review without retrying', async () => {
    const kernel = createCodeyKernel<string>({ agent: runtime(), childTools: ['read'], maxConcurrency: 1 })
    const lifecycle: unknown[] = []
    kernel.events.subscribe(({ event }) => { if (event.type === 'agent-finished') lifecycle.push(event) })
    const batch = await kernel.orchestrator.runBatch({
      toolCallId: 'governed', parentAgentId: kernel.root.agentId, parentTaskId: 'task-root',
      tasks: ['Implement endpoint'], taskIds: ['task-review-error'], timeoutMs: 10_000, metadata: undefined,
      acceptance: { maxRevisionAttempts: 2, evaluate: () => { throw new Error('review service unavailable') } },
      execute: () => Promise.resolve({ value: 'completed output' }),
    })
    expect(batch.results[0]).toMatchObject({
      state: 'failed', attempts: 1, error: expect.stringContaining('Automatic acceptance review unavailable'),
      value: { value: 'completed output', acceptanceReview: { decision: 'human_review' } },
    })
    expect(lifecycle).toMatchObject([{
      state: 'completed', error: expect.stringContaining('Automatic acceptance review unavailable'),
      acceptanceReview: { decision: 'human_review' }, value: 'completed output',
    }])
  })
})
