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
