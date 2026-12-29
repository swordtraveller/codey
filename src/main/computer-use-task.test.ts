import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImageAttachment } from '../shared/image-attachments'
import type { Project } from '../shared/types'
import type { WindowObservation, WindowTarget } from './window-observer'

const openPath = vi.hoisted(() => vi.fn(async () => ''))
vi.mock('electron', () => ({ shell: { openPath } }))

import {
  ComputerUseTaskControl,
  ComputerUseTaskError,
  containedPath,
  readComputerUseStatus,
  safeRelativeDirectory,
  toComputerUseResult,
} from './computer-use-task'

const target: WindowTarget = { key: '101:202:303:404', title: 'Computer Use fixture', app: 'Chrome', pid: 202 }
const image: ImageAttachment = { id: 'image-1', name: 'window.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' }

function observation(controls: string): WindowObservation {
  return { title: target.title, controls, image }
}

function project(folderPath: string): Project {
  return { id: 'project-1', folders: [{ id: 'folder-1', path: folderPath }] } as Project
}

function setup(initialControls: string, afterClickControls: string, onSystemFailure?: (error: unknown) => void) {
  let controls = initialControls
  const clickBlueCircle = vi.fn(async (_targetId: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    controls = afterClickControls
    return { x: 123, y: 456, componentArea: 1_234 }
  })
  const adapter = {
    list: vi.fn(async () => [target]),
    read: vi.fn(async (_targetId: string, signal: AbortSignal) => {
      signal.throwIfAborted()
      return observation(controls)
    }),
    clickBlueCircle,
  }
  const host = { registerStop: vi.fn(() => true), unregisterStop: vi.fn() }
  return { control: new ComputerUseTaskControl(adapter, host, onSystemFailure), adapter, host }
}

let roots: string[] = []
afterEach(async () => {
  vi.clearAllMocks()
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('Computer Use task safety and verification', () => {
  it('accepts only a relative directory and rejects traversal or absolute paths', () => {
    expect(safeRelativeDirectory('computer-use-acceptance')).toBe('computer-use-acceptance')
    expect(safeRelativeDirectory(' nested\\trial/ ')).toBe(['nested', 'trial'].join(sep))
    for (const value of ['', '   ', '.', '..', '../outside', 'nested/../../outside', '/tmp/outside', '\\tmp\\outside', 'C:\\outside', 'nested:name']) {
      expect(() => safeRelativeDirectory(value)).toThrow()
    }
  })

  it('keeps the destination lexically inside the selected project folder', () => {
    const root = resolve('project-root')
    expect(containedPath(root, join(root, 'nested', 'computer-use-check.html'))).toBe(true)
    expect(containedPath(root, resolve(root, '..', 'outside', 'computer-use-check.html'))).toBe(false)
  })

  it('rejects an existing fixture without modifying its contents', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codey-computer-use-'))
    roots.push(root)
    const directory = join(root, 'existing')
    const path = join(directory, 'computer-use-check.html')
    await import('node:fs/promises').then(fs => fs.mkdir(directory, { recursive: true }))
    await writeFile(path, 'keep this file', 'utf8')
    const { control } = setup('验收状态 等待点击 点击计数 0', '验收状态 验收通过 点击计数 1')

    await expect(control.create(project(root), 'conversation-1', 'folder-1', 'existing', 'normal'))
      .rejects.toMatchObject({ code: 'fileExists', relativePath: join('existing', 'computer-use-check.html') })
    await expect(readFile(path, 'utf8')).resolves.toBe('keep this file')
  })

  it('requires an opened page and a selected window before dispatching a click', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codey-computer-use-'))
    roots.push(root)
    const reportSystemFailure = vi.fn()
    const { control, adapter } = setup('验收状态 等待点击 点击计数 0', '验收状态 验收通过 点击计数 1', reportSystemFailure)
    const task = await control.create(project(root), 'conversation-1', 'folder-1', 'not-opened', 'normal')
    const [choice] = await control.list('project-1:conversation-1')

    await expect(control.runTask('project-1', 'conversation-1', task.id, choice.id)).rejects.toMatchObject({ code: 'pageNotOpen' })
    expect(adapter.clickBlueCircle).not.toHaveBeenCalled()
  })

  it('rejects an opened page when no window selection is supplied', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codey-computer-use-'))
    roots.push(root)
    const reportSystemFailure = vi.fn()
    const { control, adapter } = setup('验收状态 等待点击 点击计数 0', '验收状态 验收通过 点击计数 1', reportSystemFailure)
    const task = await control.create(project(root), 'conversation-1', 'folder-1', 'opened-no-window', 'normal')
    await control.open('project-1', 'conversation-1', task.id)

    await expect(control.runTask('project-1', 'conversation-1', task.id, 'missing-choice')).rejects.toMatchObject({ code: 'windowExpired' })
    expect(adapter.clickBlueCircle).not.toHaveBeenCalled()
  })

  it('reports success only when status and count both match', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codey-computer-use-'))
    roots.push(root)
    const { control, adapter, host } = setup('验收状态 等待点击 点击计数 0', '验收状态 验收通过 点击计数 1')
    const task = await control.create(project(root), 'conversation-1', 'folder-1', 'normal', 'normal')
    await control.open('project-1', 'conversation-1', task.id)
    const [choice] = await control.list('project-1:conversation-1')

    const evidence = await control.runTask('project-1', 'conversation-1', task.id, choice.id)
    expect(evidence.success).toBe(true)
    expect(evidence.actualStatus).toBe('验收通过')
    expect(evidence.actualCount).toBe(1)
    expect(adapter.read).toHaveBeenCalledTimes(2)
    expect(adapter.clickBlueCircle).toHaveBeenCalledOnce()
    expect(host.unregisterStop).toHaveBeenCalledOnce()
    expect(evidence.events.map(item => item.kind)).toEqual(['file', 'desktop', 'desktop', 'desktop', 'desktop', 'verify'])
  })

  it('reports the fault fixture as failure even when the page says success', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codey-computer-use-'))
    roots.push(root)
    const { control } = setup('验收状态 等待点击 点击计数 0', '验收状态 验收通过 点击计数 0')
    const task = await control.create(project(root), 'conversation-1', 'folder-1', 'fault', 'fault')
    await control.open('project-1', 'conversation-1', task.id)
    const [choice] = await control.list('project-1:conversation-1')

    const evidence = await control.runTask('project-1', 'conversation-1', task.id, choice.id)
    expect(evidence.success).toBe(false)
    expect(evidence.actualStatus).toBe('验收通过')
    expect(evidence.actualCount).toBe(0)
    expect(evidence.reason).toContain('未修复或重试')
  })

  it('parses status and count independently from accessibility text', () => {
    expect(readComputerUseStatus(observation('验收状态 验收通过 点击计数 1'))).toEqual({ status: '验收通过', count: 1 })
    expect(readComputerUseStatus(observation('验收状态 验收通过 点击计数 0'))).toEqual({ status: '验收通过', count: 0 })
    expect(readComputerUseStatus(observation('图形观察区'))).toEqual({ status: undefined, count: undefined })
  })

  it('serializes expected refusals as business results and hides unexpected fault details', async () => {
    const report = vi.fn()
    await expect(toComputerUseResult(async () => {
      throw new ComputerUseTaskError('fileExists', 'trial/computer-use-check.html')
    }, report)).resolves.toEqual({ ok: false, code: 'fileExists', relativePath: 'trial/computer-use-check.html' })
    expect(report).not.toHaveBeenCalled()

    await expect(toComputerUseResult(async () => { throw new Error('private implementation detail') }, report))
      .resolves.toEqual({ ok: false, code: 'system' })
    expect(report).toHaveBeenCalledOnce()
  })

  it('keeps unexpected post-click failures as failed evidence without exposing internals or retrying', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codey-computer-use-'))
    roots.push(root)
    const reportSystemFailure = vi.fn()
    const { control, adapter } = setup('验收状态 等待点击 点击计数 0', '验收状态 验收通过 点击计数 1', reportSystemFailure)
    const read = adapter.read.getMockImplementation()!
    adapter.read.mockImplementationOnce(read).mockImplementationOnce(async () => {
      throw new Error('sensitive native stack detail')
    })
    const task = await control.create(project(root), 'conversation-1', 'folder-1', 'system-failure', 'normal')
    await control.open('project-1', 'conversation-1', task.id)
    const [choice] = await control.list('project-1:conversation-1')

    const evidence = await control.runTask('project-1', 'conversation-1', task.id, choice.id)
    expect(evidence.success).toBe(false)
    expect(evidence.interruption).toBe('system')
    expect(evidence.reason).toContain('未重试')
    expect(evidence.reason).not.toContain('sensitive native stack detail')
    expect(adapter.clickBlueCircle).toHaveBeenCalledOnce()
    expect(reportSystemFailure).toHaveBeenCalledOnce()
    expect(reportSystemFailure.mock.calls[0][0]).toMatchObject({ message: 'sensitive native stack detail' })
  })
})


