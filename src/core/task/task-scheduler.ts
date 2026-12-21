import { randomUUID } from 'node:crypto'
import { isTaskTerminal, type TaskState } from '../../shared/task-state'

export type TaskArtifact = Readonly<{
  artifactId: string
  taskId: string
  type: string
  summary: string
  evidence?: readonly string[]
  affectedFiles?: readonly string[]
  confidence?: number
  validationStatus?: string
}>

export type TaskArtifactDraft = Omit<TaskArtifact, 'artifactId' | 'taskId'> & { artifactId?: string }

export type TaskSpec = Readonly<{
  id?: string
  parentTaskId?: string
  dependencies?: readonly string[]
  label?: string
  priority?: number
  timeoutMs?: number
  maxAttempts?: number
}>

export type TaskOutcome<T> = Readonly<{
  value: T
  success?: boolean
  error?: string
  artifacts?: readonly TaskArtifactDraft[]
}>

export type TaskExecutionContext = Readonly<{
  task: TaskSnapshot
  signal: AbortSignal
  attempt: number
  publishArtifact(draft: TaskArtifactDraft): TaskArtifact
}>

export type TaskExecutor<T> = (context: TaskExecutionContext) => Promise<TaskOutcome<T>>

export type TaskDefinition<T> = Readonly<{
  spec?: TaskSpec
  execute: TaskExecutor<T>
}>

export type TaskSnapshot = Readonly<{
  id: string
  parentTaskId?: string
  dependencies: readonly string[]
  label: string
  priority: number
  timeoutMs?: number
  maxAttempts: number
  state: TaskState
  attempts: number
  createdAt: number
  startedAt?: number
  endedAt?: number
  error?: string
  artifactIds: readonly string[]
}>

export type TaskSchedulerEvent =
  | Readonly<{ type: 'task-created'; task: TaskSnapshot }>
  | Readonly<{
      type: 'task-state'
      taskId: string
      parentTaskId?: string
      state: TaskState
      attempt: number
      error?: string
      artifactIds: readonly string[]
    }>
  | Readonly<{ type: 'artifact-produced'; taskId: string; artifact: TaskArtifact }>

export type TaskResult<T> = TaskSnapshot & Readonly<{
  value?: T
  artifacts: readonly TaskArtifact[]
}>

type MutableTask<T> = {
  id: string
  parentTaskId?: string
  dependencies: string[]
  label: string
  priority: number
  timeoutMs?: number
  maxAttempts: number
  state: TaskState
  attempts: number
  createdAt: number
  startedAt?: number
  endedAt?: number
  error?: string
  artifactIds: string[]
  artifacts: TaskArtifact[]
  value?: T
  controller: AbortController
  termination?: Extract<TaskState, 'cancelled' | 'timed_out'>
}

type Options = Readonly<{
  concurrency?: number
  signal?: AbortSignal
  onEvent?: (event: TaskSchedulerEvent) => void
  now?: () => number
}>

export type TaskScheduler<T> = Readonly<{
  add(spec: TaskSpec, execute: TaskExecutor<T>): string
  addAll(definitions: readonly TaskDefinition<T>[]): readonly string[]
  run(): Promise<readonly TaskResult<T>[]>
  cancel(reason?: string): void
  snapshot(taskId: string): TaskSnapshot | undefined
  snapshots(): readonly TaskSnapshot[]
  signal: AbortSignal
}>

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`Invalid ${name}`)
  return value
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A deterministic, bounded scheduler for one task batch. */
export function createTaskScheduler<T>(options: Options = {}): TaskScheduler<T> {
  const concurrency = positiveInteger('concurrency', options.concurrency ?? 1)
  const now = options.now ?? Date.now
  const onEvent = options.onEvent
  const controller = new AbortController()
  const tasks = new Map<string, MutableTask<T>>()
  const executors = new Map<string, TaskExecutor<T>>()
  const artifacts = new Map<string, TaskArtifact>()
  let order: string[] = []
  let running = 0
  let settled = false
  let cancelled = false
  let cancelReason = 'Cancelled'
  let resolveRun: ((results: TaskResult<T>[]) => void) | undefined
  let runPromise: Promise<TaskResult<T>[]> | undefined

  const abortExternal = (): void => cancel('Cancelled by parent')
  if (options.signal?.aborted) abortExternal()
  else options.signal?.addEventListener('abort', abortExternal, { once: true })

  function snapshot(task: MutableTask<T>): TaskSnapshot {
    return {
      id: task.id,
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      dependencies: [...task.dependencies],
      label: task.label,
      priority: task.priority,
      ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
      maxAttempts: task.maxAttempts,
      state: task.state,
      attempts: task.attempts,
      createdAt: task.createdAt,
      ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
      ...(task.error ? { error: task.error } : {}),
      artifactIds: [...task.artifactIds],
    }
  }

  function emit(event: TaskSchedulerEvent): void {
    try { onEvent?.(event) } catch { /* Observability must not corrupt task execution. */ }
  }

  function state(task: MutableTask<T>, next: TaskState, error?: string): void {
    task.state = next
    if (error) task.error = error
    if (isTaskTerminal(next)) task.endedAt = now()
    emit({
      type: 'task-state',
      taskId: task.id,
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      state: next,
      attempt: task.attempts,
      ...(task.error ? { error: task.error } : {}),
      artifactIds: [...task.artifactIds],
    })
  }

  function publish(task: MutableTask<T>, draft: TaskArtifactDraft): TaskArtifact {
    if (task.state !== 'running') throw new Error(`Task ${task.id} is not running`)
    if (!draft || typeof draft.type !== 'string' || !draft.type || typeof draft.summary !== 'string') {
      throw new Error('Invalid task artifact')
    }
    const artifactId = draft.artifactId || randomUUID()
    if (artifacts.has(artifactId)) throw new Error(`Duplicate artifact id: ${artifactId}`)
    const artifact: TaskArtifact = {
      artifactId,
      taskId: task.id,
      type: draft.type,
      summary: draft.summary,
      ...(draft.evidence ? { evidence: [...draft.evidence] } : {}),
      ...(draft.affectedFiles ? { affectedFiles: [...draft.affectedFiles] } : {}),
      ...(draft.confidence !== undefined ? { confidence: draft.confidence } : {}),
      ...(draft.validationStatus ? { validationStatus: draft.validationStatus } : {}),
    }
    artifacts.set(artifactId, artifact)
    task.artifacts.push(artifact)
    task.artifactIds.push(artifactId)
    emit({ type: 'artifact-produced', taskId: task.id, artifact })
    return artifact
  }

  function dependencyBlocked(task: MutableTask<T>): boolean {
    return task.dependencies.some(id => {
      const dependency = tasks.get(id)
      return dependency !== undefined && isTaskTerminal(dependency.state) && dependency.state !== 'completed'
    })
  }

  function dependenciesComplete(task: MutableTask<T>): boolean {
    return task.dependencies.every(id => tasks.get(id)?.state === 'completed')
  }

  function result(task: MutableTask<T>): TaskResult<T> {
    return {
      ...snapshot(task),
      ...(task.value !== undefined ? { value: task.value } : {}),
      artifacts: task.artifacts.map(artifact => ({ ...artifact })),
    }
  }

  function validateSpec(spec: TaskSpec): void {
    if (spec.id !== undefined && (!spec.id.trim() || spec.id !== spec.id.trim())) {
      throw new Error('Task id must be a non-empty trimmed string')
    }
    if (spec.parentTaskId !== undefined && (!spec.parentTaskId.trim() || spec.parentTaskId !== spec.parentTaskId.trim())) {
      throw new Error('parentTaskId must be a non-empty trimmed string')
    }
    if (spec.dependencies?.some(id => !id || id !== id.trim())) {
      throw new Error('Task dependencies must be non-empty trimmed strings')
    }
    if (new Set(spec.dependencies ?? []).size !== (spec.dependencies?.length ?? 0)) {
      throw new Error('Task dependencies must be unique')
    }
    if (spec.priority !== undefined && !Number.isFinite(spec.priority)) throw new Error('Invalid task priority')
    if (spec.timeoutMs !== undefined) positiveInteger('timeoutMs', spec.timeoutMs)
    if (spec.maxAttempts !== undefined) positiveInteger('maxAttempts', spec.maxAttempts)
  }

  function add(spec: TaskSpec = {}, execute: TaskExecutor<T>): string {
    if (runPromise || settled) throw new Error('Task batch has already started')
    if (typeof execute !== 'function') throw new TypeError('Task executor must be a function')
    validateSpec(spec)
    const id = spec.id ?? randomUUID()
    if (tasks.has(id)) throw new Error(`Duplicate task id: ${id}`)
    const task: MutableTask<T> = {
      id,
      ...(spec.parentTaskId ? { parentTaskId: spec.parentTaskId } : {}),
      dependencies: [...(spec.dependencies ?? [])],
      label: spec.label ?? id,
      priority: spec.priority ?? 0,
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
      maxAttempts: spec.maxAttempts ?? 1,
      state: 'queued',
      attempts: 0,
      createdAt: now(),
      artifactIds: [],
      artifacts: [],
      controller: new AbortController(),
    }
    tasks.set(id, task)
    executors.set(id, execute)
    order.push(id)
    emit({ type: 'task-created', task: snapshot(task) })
    if (cancelled) state(task, 'cancelled', cancelReason)
    return id
  }

  function addAll(definitions: readonly TaskDefinition<T>[]): readonly string[] {
    if (!Array.isArray(definitions)) throw new TypeError('Task definitions must be an array')
    const ids: string[] = []
    for (const definition of definitions) {
      if (!definition || typeof definition.execute !== 'function') throw new TypeError('Task executor must be a function')
      ids.push(add(definition.spec ?? {}, definition.execute))
    }
    return ids
  }

  function validateGraph(): void {
    for (const task of tasks.values()) {
      for (const dependency of task.dependencies) {
        if (!tasks.has(dependency)) throw new Error(`Unknown task dependency: ${dependency}`)
      }
    }
  }

  function markBlocked(task: MutableTask<T>, error: string): void {
    if (task.state !== 'queued') return
    state(task, 'blocked', error)
  }

  function markUnresolvableTasks(): void {
    let changed = true
    while (changed) {
      changed = false
      for (const task of tasks.values()) {
        if (task.state === 'queued' && dependencyBlocked(task)) {
          const failedDependency = task.dependencies.find(id => {
            const dependency = tasks.get(id)
            return dependency !== undefined && isTaskTerminal(dependency.state) && dependency.state !== 'completed'
          })
          markBlocked(task, `Dependency failed: ${failedDependency ?? 'unknown'}`)
          changed = true
        }
      }
    }
    if (running > 0 || [...tasks.values()].some(task => task.state === 'queued' && dependenciesComplete(task))) return
    for (const task of tasks.values()) {
      if (task.state === 'queued') markBlocked(task, 'Dependencies cannot be satisfied')
    }
  }

  function finishIfDone(): void {
    if (settled || !resolveRun || [...tasks.values()].some(task => !isTaskTerminal(task.state))) return
    settled = true
    options.signal?.removeEventListener('abort', abortExternal)
    const resolve = resolveRun
    resolveRun = undefined
    resolve(order.map(id => result(tasks.get(id)!)))
  }

  function timeoutTask(task: MutableTask<T>): void {
    if (settled || task.state !== 'running') return
    task.termination = 'timed_out'
    task.controller.abort(new Error('Task timed out'))
    running--
    state(task, 'timed_out', 'Task timed out')
    pump()
  }

  function failOrRetry(task: MutableTask<T>, error: string): void {
    if (task.state !== 'running') return
    running--
    if (!cancelled && task.attempts < task.maxAttempts) state(task, 'queued', error)
    else state(task, 'failed', error)
    pump()
  }

  function complete(task: MutableTask<T>, outcome: TaskOutcome<T>): void {
    if (task.state !== 'running') return
    try {
      if (!outcome || typeof outcome !== 'object') throw new Error('Task returned an invalid outcome')
      for (const artifact of outcome.artifacts ?? []) publish(task, artifact)
      task.value = outcome.value
      const success = outcome.success !== false && outcome.error === undefined
      if (!success) {
        failOrRetry(task, outcome.error || 'Task reported failure')
        return
      }
      running--
      state(task, 'completed')
    } catch (error) {
      failOrRetry(task, errorText(error))
      return
    }
    pump()
  }

  function start(task: MutableTask<T>): void {
    const executor = executors.get(task.id)!
    task.error = undefined
    task.attempts++
    task.startedAt ??= now()
    running++
    state(task, 'running')
    let timer: ReturnType<typeof setTimeout> | undefined
    if (task.timeoutMs !== undefined) timer = setTimeout(() => timeoutTask(task), task.timeoutMs)
    const context: TaskExecutionContext = {
      task: snapshot(task),
      signal: task.controller.signal,
      attempt: task.attempts,
      publishArtifact: draft => publish(task, draft),
    }
    Promise.resolve().then(() => executor(context)).then(
      outcome => { if (timer) clearTimeout(timer); complete(task, outcome) },
      error => { if (timer) clearTimeout(timer); failOrRetry(task, errorText(error)) },
    )
  }

  function pump(): void {
    if (settled) return
    if (cancelled) {
      finishIfDone()
      return
    }
    markUnresolvableTasks()
    while (running < concurrency) {
      const task = order
        .map(id => tasks.get(id)!)
        .filter(candidate => candidate.state === 'queued' && dependenciesComplete(candidate))
        .sort((a, b) => b.priority - a.priority || order.indexOf(a.id) - order.indexOf(b.id))[0]
      if (!task) break
      start(task)
    }
    markUnresolvableTasks()
    finishIfDone()
  }

  function cancel(reason = 'Cancelled'): void {
    if (settled) return
    cancelled = true
    cancelReason = reason || 'Cancelled'
    controller.abort(new Error(cancelReason))
    for (const task of tasks.values()) {
      if (task.state === 'queued') state(task, 'cancelled', cancelReason)
      else if (task.state === 'running') {
        task.termination = 'cancelled'
        task.controller.abort(new Error(cancelReason))
        running--
        state(task, 'cancelled', cancelReason)
      }
    }
    finishIfDone()
  }

  function run(): Promise<TaskResult<T>[]> {
    if (runPromise) return runPromise
    try { validateGraph() } catch (error) { return Promise.reject(error) }
    runPromise = new Promise<TaskResult<T>[]>(resolve => {
      resolveRun = resolve
      pump()
    })
    return runPromise
  }

  return {
    add,
    addAll,
    run,
    cancel,
    snapshot: (taskId: string) => {
      const task = tasks.get(taskId)
      return task ? snapshot(task) : undefined
    },
    snapshots: () => order.map(id => snapshot(tasks.get(id)!)),
    signal: controller.signal,
  }
}
