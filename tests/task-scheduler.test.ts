import { describe, expect, it, vi } from 'vitest'
import { createTaskScheduler } from '../src/core/task/task-scheduler'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

 describe('Task scheduler', () => {
  it('bounds concurrency and returns results in input order', async () => {
    let active = 0
    let peak = 0
    const scheduler = createTaskScheduler<string>({ concurrency: 2 })
    scheduler.add({ id: 'slow', priority: -1 }, async () => {
      active++
      peak = Math.max(peak, active)
      await wait(20)
      active--
      return { value: 'slow' }
    })
    scheduler.add({ id: 'fast', priority: 10 }, async () => {
      active++
      peak = Math.max(peak, active)
      await wait(2)
      active--
      return { value: 'fast' }
    })
    scheduler.add({ id: 'last' }, async () => ({ value: 'last' }))

    const results = await scheduler.run()
    expect(peak).toBe(2)
    expect(results.map(result => result.id)).toEqual(['slow', 'fast', 'last'])
    expect(results.map(result => result.value)).toEqual(['slow', 'fast', 'last'])
  })

  it('emits task state transitions and associates artifacts with a task', async () => {
    const events: string[] = []
    const scheduler = createTaskScheduler<string>({
      onEvent: event => events.push(event.type === 'task-state' ? `${event.taskId}:${event.state}` : event.type),
    })
    const id = scheduler.add({ id: 'build', label: 'Build', maxAttempts: 2 }, async context => {
      context.publishArtifact({ type: 'evidence', summary: 'compiled' })
      return { value: 'ok' }
    })

    const [result] = await scheduler.run()
    expect(result).toMatchObject({ id, state: 'completed', attempts: 1, value: 'ok' })
    expect(result.artifacts).toHaveLength(1)
    expect(result.artifacts[0]).toMatchObject({ taskId: id, type: 'evidence', summary: 'compiled' })
    expect(events).toEqual(['task-created', 'build:running', 'artifact-produced', 'build:completed'])
  })

  it('retries failed tasks and then completes', async () => {
    let attempts = 0
    const scheduler = createTaskScheduler<number>()
    scheduler.add({ id: 'retry', maxAttempts: 2 }, async () => {
      attempts++
      if (attempts === 1) throw new Error('transient')
      return { value: attempts }
    })

    const [result] = await scheduler.run()
    expect(result).toMatchObject({ id: 'retry', state: 'completed', attempts: 2, value: 2 })
  })

  it('blocks dependents when a dependency fails', async () => {
    const scheduler = createTaskScheduler<string>({ concurrency: 2 })
    scheduler.add({ id: 'failed' }, async () => { throw new Error('nope') })
    scheduler.add({ id: 'dependent', dependencies: ['failed'] }, async () => ({ value: 'unreachable' }))
    scheduler.add({ id: 'independent' }, async () => ({ value: 'ok' }))

    const results = await scheduler.run()
    expect(results.map(result => result.state)).toEqual(['failed', 'blocked', 'completed'])
    expect(results[1].error).toContain('Dependency failed: failed')
  })

  it('marks an unsatisfiable cycle blocked instead of waiting forever', async () => {
    const scheduler = createTaskScheduler<void>()
    scheduler.add({ id: 'a', dependencies: ['b'] }, async () => ({ value: undefined }))
    scheduler.add({ id: 'b', dependencies: ['a'] }, async () => ({ value: undefined }))

    const results = await scheduler.run()
    expect(results.map(result => result.state)).toEqual(['blocked', 'blocked'])
  })

  it('finishes timed out and externally cancelled tasks even when executors ignore abort', async () => {
    const timed = createTaskScheduler<void>({ concurrency: 1 })
    timed.add({ id: 'timed', timeoutMs: 5 }, async () => new Promise(() => undefined))
    const [timedResult] = await timed.run()
    expect(timedResult).toMatchObject({ id: 'timed', state: 'timed_out', error: 'Task timed out' })

    const controller = new AbortController()
    const cancelled = createTaskScheduler<void>({ signal: controller.signal })
    cancelled.add({ id: 'cancelled' }, async () => new Promise(() => undefined))
    const pending = cancelled.run()
    controller.abort()
    const [cancelledResult] = await pending
    expect(cancelledResult.state).toBe('cancelled')
  })

  it('validates duplicate IDs and unknown dependencies', async () => {
    const scheduler = createTaskScheduler<void>()
    scheduler.add({ id: 'same' }, async () => ({ value: undefined }))
    expect(() => scheduler.add({ id: 'same' }, async () => ({ value: undefined }))).toThrow('Duplicate task id')

    const unknown = createTaskScheduler<void>()
    unknown.add({ id: 'task', dependencies: ['missing'] }, async () => ({ value: undefined }))
    await expect(unknown.run()).rejects.toThrow('Unknown task dependency: missing')
  })

  it('does not let observability failures interrupt execution', async () => {
    const scheduler = createTaskScheduler<string>({ onEvent: () => { throw new Error('telemetry offline') } })
    scheduler.add({ id: 'ok' }, async () => ({ value: 'ok' }))
    await expect(scheduler.run()).resolves.toMatchObject([{ id: 'ok', state: 'completed', value: 'ok' }])
    expect(vi.isMockFunction(scheduler.run)).toBe(false)
  })
})
