import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitCreateDetachedWorktree, gitRemoveWorktree, gitRepositorySnapshot, gitWorkspaceChanges, type GitWorkspaceChanges } from './git'
import { safeResolveRegularPath } from './sandbox'
import type { ParallelAgentWorkspaceStatus } from '../shared/parallel-agents-view'

export type ParallelAgentWorkspaceAction = 'status' | 'diff' | 'apply' | 'discard'
export type ParallelAgentWorkspaceHandle = Readonly<{
  workspaceId: string
  taskId: string
  path: string
  baseHead: string
}>
export type ParallelAgentWorkspaceSummary = Omit<ParallelAgentWorkspaceHandle, 'path'> & Readonly<{
  status: ParallelAgentWorkspaceStatus
  changedFiles: readonly string[]
  diff?: string
}>

type WorkspaceRecord = ParallelAgentWorkspaceHandle & {
  root: string
  status: ParallelAgentWorkspaceStatus
  changes: GitWorkspaceChanges
  removed: boolean
}

type Edit = { target: string; before?: Buffer; after?: Buffer; mode?: number }
const maxBatchBytes = 32 * 1024 * 1024
const pathKey = (path: string) => process.platform === 'linux' ? path : path.toLowerCase()

async function statIfPresent(path: string) {
  try { return await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

/** Check every destination first. A failed write restores earlier writes in reverse
 * order. Do not start new work after cancellation, but always drain rollback. */
async function applyEdits(edits: Edit[], signal?: AbortSignal) {
  const undo: Array<() => Promise<void>> = []
  try {
    for (const { target, before, after, mode } of edits) {
      signal?.throwIfAborted()
      if (before) {
        if (!(await readFile(target)).equals(before)) throw new Error('The source repository changed during apply')
        undo.push(() => writeFile(target, before, { mode }))
        if (after) await writeFile(target, after)
        else await rm(target)
      } else if (after) {
        const first = await mkdir(dirname(target), { recursive: true })
        if (first) {
          const created: string[] = []
          for (let dir = dirname(target); ; dir = dirname(dir)) {
            created.push(dir)
            if (dir === first || dirname(dir) === dir) break
          }
          for (const dir of created.reverse()) undo.push(() => rmdir(dir))
        }
        const file = await open(target, 'wx', mode)
        undo.push(() => rm(target))
        try { await file.writeFile(after) } finally { await file.close() }
      }
    }
    signal?.throwIfAborted()
  } catch (error) {
    const failures = [error]
    for (const restore of undo.reverse()) {
      try { await restore() } catch (cause) { failures.push(cause) }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Apply failed and rollback was incomplete; inspect the source worktree')
    throw error
  }
}

/** Run-scoped detached worktrees. Only explicit apply writes to the source. */
export function createParallelAgentWorkspaceManager(repositoryPath: string, signal?: AbortSignal) {
  const records = new Map<string, WorkspaceRecord>()
  const applied = new Set<string>()
  let mutating = false

  async function create(taskId: string, expectedHead?: string): Promise<ParallelAgentWorkspaceHandle> {
    const source = await gitRepositorySnapshot(repositoryPath, signal)
    if (source.changedFiles.length || expectedHead && source.head !== expectedHead) {
      throw new Error('Isolated development requires a clean source Git worktree at the same commit; commit or stash local changes first')
    }
    signal?.throwIfAborted()
    const path = await realpath(await mkdtemp(join(tmpdir(), 'codey-agent-worktree-')))
    try {
      // Do not interrupt Git halfway through worktree registration.
      await gitCreateDetachedWorktree(source.root, path, source.head)
    } catch (error) {
      // A checkout failure can leave Git metadata even when the directory is empty.
      await gitRemoveWorktree(source.root, path).catch(() => undefined)
      await rm(path, { recursive: true, force: true })
      throw error
    }
    const handle = { workspaceId: randomUUID(), taskId, path, baseHead: source.head }
    records.set(handle.workspaceId, { ...handle, root: source.root, status: 'active', removed: false,
      changes: { diff: '', changedFiles: [], fileChanges: [] } })
    return handle
  }

  function lookup(id: string) {
    const record = records.get(id)
    if (!record) throw new Error('Unknown isolated workspace')
    return record
  }

  function summary(record: WorkspaceRecord): ParallelAgentWorkspaceSummary {
    const { workspaceId, taskId, status, changes, baseHead } = record
    return { workspaceId, taskId, status, changedFiles: changes.changedFiles, baseHead,
      ...(changes.diff ? { diff: changes.diff } : {}) }
  }

  async function inspect(id: string) {
    const record = lookup(id)
    if (record.status === 'active') record.changes = await gitWorkspaceChanges(record.path, record.baseHead, signal)
    return summary(record)
  }

  async function apply(record: WorkspaceRecord) {
    if (record.status !== 'active') throw new Error(`Workspace is already ${record.status}`)
    await inspect(record.workspaceId)
    const source = await gitRepositorySnapshot(repositoryPath, signal)
    if (source.root !== record.root || source.head !== record.baseHead) throw new Error('The source repository changed HEAD or root')
    const occupied = new Set([...applied, ...source.changedFiles.map(pathKey)])
    const edits: Edit[] = []
    let bytes = 0
    for (const { path, status } of record.changes.fileChanges) {
      if (occupied.has(pathKey(path))) throw new Error('The source repository changed at ' + path + '; refusing to overwrite it')
      occupied.add(pathKey(path))
      const target = await safeResolveRegularPath(source.root, path)
      const from = await safeResolveRegularPath(record.path, path)
      const before = await statIfPresent(target)
      const after = await statIfPresent(from)
      if (Boolean(before) !== (status !== 'A') || Boolean(after) !== (status !== 'D')) {
        throw new Error('Unexpected file at ' + path + '; refusing to apply')
      }
      bytes += (before?.size ?? 0) + (after?.size ?? 0)
      if (bytes > maxBatchBytes) throw new Error('Isolated changes exceed the 32 MiB apply limit')
      edits.push({ target, mode: before?.mode ?? after?.mode,
        before: before && await readFile(target), after: after && await readFile(from) })
    }
    await applyEdits(edits, signal)
    for (const path of record.changes.changedFiles) applied.add(pathKey(path))
    record.status = 'applied'
  }

  async function remove(record: WorkspaceRecord) {
    if (record.removed) return
    await gitRemoveWorktree(record.root, record.path)
    record.removed = true
    if (record.status === 'active') record.status = 'discarded'
  }

  async function handle(id: string, action: ParallelAgentWorkspaceAction): Promise<ParallelAgentWorkspaceSummary> {
    if (mutating) throw new Error('An isolated workspace operation is in progress')
    const record = lookup(id)
    if (action === 'diff') return inspect(id)
    if (action === 'status') {
      const { diff: _diff, ...status } = await inspect(id)
      return status
    }
    mutating = true
    try {
      if (action === 'apply') await apply(record)
      else if (action === 'discard') {
        // Even malformed or oversized changes must remain discardable.
        if (record.status === 'active') await inspect(id).catch(() => undefined)
      } else throw new Error('Unknown isolated workspace action')
      try { await remove(record) } catch (error) {
        // Applying succeeded. Do not invite a duplicate apply; retry removal on close.
        if (record.status !== 'applied') throw error
      }
      return summary(record)
    } finally { mutating = false }
  }

  async function cleanup(notify: (result: ParallelAgentWorkspaceSummary) => void, ids = [...records.keys()]) {
    const errors: unknown[] = []
    for (const id of ids) {
      const record = lookup(id)
      try { await remove(record) } catch (error) {
        errors.push(error)
        if (record.status === 'active') record.status = 'unavailable'
      }
      notify(summary(record))
    }
    if (errors.length) throw new AggregateError(errors, 'Could not remove all isolated worktrees')
  }

  return {
    create, inspect, handle, cleanup,
    apply: (id: string) => handle(id, 'apply'),
    discard: (id: string) => handle(id, 'discard'),
    hasActive: () => [...records.values()].some(record => record.status === 'active'),
  }
}
