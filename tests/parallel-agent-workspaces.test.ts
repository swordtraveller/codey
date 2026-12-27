import { link, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createParallelAgentWorkspaceManager } from '../src/main/parallel-agent-workspaces'
import { createTemporaryDirectory, initializeGitRepository, removeTemporaryDirectory, runGit } from './helpers'

vi.setConfig({ testTimeout: 30_000 })

describe('parallel agent workspaces', () => {
  let repository = ''

  beforeEach(async () => {
    repository = await createTemporaryDirectory('codey-agent-workspace-')
    initializeGitRepository(repository)
    await writeFile(join(repository, 'tracked.txt'), 'initial\n', 'utf8')
    runGit(repository, 'add', 'tracked.txt')
    runGit(repository, 'commit', '-m', 'initial commit')
  })

  afterEach(async () => {
    await removeTemporaryDirectory(repository)
  })

  it('keeps isolated edits separate until apply is requested', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    const workspace = await manager.create('task-1')
    try {
      await writeFile(join(workspace.path, 'tracked.txt'), 'isolated change\n', 'utf8')
      await writeFile(join(workspace.path, 'new.txt'), 'new file\n', 'utf8')

      const status = await manager.handle(workspace.workspaceId, 'status')
      expect(status).toMatchObject({ status: 'active', taskId: 'task-1', changedFiles: expect.arrayContaining(['new.txt', 'tracked.txt']) })
      expect(status.diff).toBeUndefined()
      const preview = await manager.handle(workspace.workspaceId, 'diff')
      expect(preview.diff).toContain('isolated change')
      expect(preview.diff).toContain('+new file')
      expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('initial\n')

      const applied = await manager.handle(workspace.workspaceId, 'apply')
      expect(applied).toMatchObject({ status: 'applied', changedFiles: expect.arrayContaining(['new.txt', 'tracked.txt']) })
      expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('isolated change\n')
      expect(await readFile(join(repository, 'new.txt'), 'utf8')).toBe('new file\n')
    } finally {
      if (manager.hasActive()) await manager.discard(workspace.workspaceId)
    }
  })

  it('discards isolated edits without changing the source repository', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    const workspace = await manager.create('task-1')
    await writeFile(join(workspace.path, 'tracked.txt'), 'discarded change\n', 'utf8')
    await writeFile(join(workspace.path, 'new.txt'), 'discarded file\n', 'utf8')

    const discarded = await manager.discard(workspace.workspaceId)
    expect(discarded.status).toBe('discarded')
    expect(discarded.changedFiles).toEqual(expect.arrayContaining(['new.txt', 'tracked.txt']))
    expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('initial\n')
    await expect(readFile(join(repository, 'new.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a dirty source and refuses to apply after the source changes', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    await writeFile(join(repository, 'dirty.txt'), 'dirty\n', 'utf8')
    await expect(manager.create('dirty-task')).rejects.toThrow('clean source Git worktree')

    await rm(join(repository, 'dirty.txt'))
    const workspace = await manager.create('task-1')
    try {
      await writeFile(join(workspace.path, 'tracked.txt'), 'isolated change\n', 'utf8')
      await writeFile(join(repository, 'tracked.txt'), 'external change\n', 'utf8')
      await expect(manager.apply(workspace.workspaceId)).rejects.toThrow('source repository changed')
    } finally {
      if (manager.hasActive()) await manager.discard(workspace.workspaceId)
    }
  })

  it('rejects a clean project whose HEAD advanced after checkout', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    try {
      const workspace = await manager.create('edit')
      await writeFile(join(workspace.path, 'tracked.txt'), 'change')
      runGit(repository, 'commit', '--allow-empty', '-m', 'new baseline')
      await expect(manager.apply(workspace.workspaceId)).rejects.toThrow('changed HEAD')
      expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('initial\n')
    } finally { await manager.cleanup(() => {}) }
  })

  it('supports deleting a tracked file and reports no active worktree after discard', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    const workspace = await manager.create('task-1')
    await rm(join(workspace.path, 'tracked.txt'))
    expect((await manager.inspect(workspace.workspaceId)).changedFiles).toEqual(['tracked.txt'])
    const applied = await manager.apply(workspace.workspaceId)
    expect(applied.status).toBe('applied')
    await expect(readFile(join(repository, 'tracked.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(manager.hasActive()).toBe(false)
  })
  it('applies disjoint worktrees in sequence and rejects an entire overlapping change set', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    try {
      const left = await manager.create('left')
      const right = await manager.create('right')
      const conflict = await manager.create('conflict')
      await writeFile(join(left.path, 'tracked.txt'), 'left')
      await writeFile(join(right.path, 'right.txt'), 'right')
      await writeFile(join(conflict.path, 'tracked.txt'), 'overlap')
      await writeFile(join(conflict.path, 'extra.txt'), 'do not apply')
      await manager.apply(left.workspaceId)
      await manager.apply(right.workspaceId)
      await expect(manager.apply(conflict.workspaceId)).rejects.toThrow('tracked.txt')
      expect(await readFile(join(repository, 'tracked.txt'), 'utf8')).toBe('left')
      expect(await readFile(join(repository, 'right.txt'), 'utf8')).toBe('right')
      await expect(readFile(join(repository, 'extra.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await manager.cleanup(() => {}) }
    expect(manager.hasActive()).toBe(false)
  })

  it('never replaces an externally created file or follows linked targets', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    try {
      const workspace = await manager.create('task')
      await writeFile(join(workspace.path, 'new.txt'), 'agent')
      await writeFile(join(repository, 'new.txt'), 'user')
      await expect(manager.apply(workspace.workspaceId)).rejects.toThrow('new.txt')
      expect(await readFile(join(repository, 'new.txt'), 'utf8')).toBe('user')
      await link(join(workspace.path, 'new.txt'), join(workspace.path, 'linked.txt'))
      await expect(manager.inspect(workspace.workspaceId)).rejects.toThrow('without links')
    } finally { await manager.cleanup(() => {}) }
  })

  it('rejects truncated Git lists but permits cleanup', async () => {
    const manager = createParallelAgentWorkspaceManager(repository)
    const workspace = await manager.create('large')
    try {
      await Promise.all(Array.from({ length: 150 }, (_, n) => writeFile(join(workspace.path, 'a'.repeat(85) + n), 'x')))
      await expect(manager.apply(workspace.workspaceId)).rejects.toThrow('complete Git change list')
    } finally { await manager.discard(workspace.workspaceId) }
    expect(manager.hasActive()).toBe(false)
  })
})
