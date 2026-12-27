import { beforeEach, expect, it, vi } from 'vitest'
const ipc = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>() }))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class Window extends EventEmitter {
    static windows: Window[] = []
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() }
    destroyed = false
    constructor(public options: unknown = {}) { super(); Window.windows.push(this) }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
  }
  return { BrowserWindow: Window, ipcMain: { handle: (name: string, handler: (...args: any[]) => any) => ipc.handlers.set(name, handler) } }
})
import { BrowserWindow } from 'electron'
import { ParallelAgentsProgressStore } from '../src/main/parallel-agents-progress'
import { parseParallelAgentsView } from '../src/shared/parallel-agents-view'
import { registerParallelAgentsWindow } from '../src/main/parallel-agents-window'

const windows = (): BrowserWindow[] => (BrowserWindow as unknown as { windows: BrowserWindow[] }).windows
const input = {
  id: 'batch-1', parameters: JSON.stringify({ tasks: ['Read the source'] }),
  result: JSON.stringify({ success: true, results: [{ index: 0, agentId: 'a', state: 'completed', report: 'Done' }] }),
}
beforeEach(() => { ipc.handlers.clear(); windows().length = 0 })

it('accepts opens only from the main window and exposes validated data only to the child', () => {
  const parent = new BrowserWindow()
  const loadRenderer = vi.fn()
  registerParallelAgentsWindow({ getMainWindow: () => parent, loadRenderer, icon: '' })
  const open = ipc.handlers.get('parallel-agents:open')!
  const data = ipc.handlers.get('parallel-agents:data')!
  expect(() => open({ sender: {} }, input)).toThrow('owner')
  expect(() => open({ sender: parent.webContents }, { ...input, result: '{}' })).toThrow('result')
  expect(() => data({ sender: parent.webContents })).toThrow('window')
  open({ sender: parent.webContents }, input)
  const child = windows()[1]
  expect(loadRenderer).toHaveBeenCalledWith(child, { view: 'parallel-agents' })
  expect(data({ sender: child.webContents })).toMatchObject({ id: 'batch-1', agents: [{ task: 'Read the source', report: 'Done' }] })
  expect(() => data({ sender: parent.webContents })).toThrow('window')
  expect(() => open({ sender: child.webContents }, input)).toThrow('owner')
  const contents = child.webContents as any
  expect(contents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' })
  const preventDefault = vi.fn()
  contents.on.mock.calls.find(([name]: [string]) => name === 'will-navigate')[1]({ preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect((child as any).options.webPreferences).toMatchObject({ contextIsolation: true, nodeIntegration: false, sandbox: true })
})

it('replaces the previous snapshot and closes the viewer with its parent', () => {
  const parent = new BrowserWindow()
  registerParallelAgentsWindow({ getMainWindow: () => parent, loadRenderer: vi.fn(), icon: '' })
  const open = ipc.handlers.get('parallel-agents:open')!
  const data = ipc.handlers.get('parallel-agents:data')!
  open({ sender: parent.webContents }, input)
  const previous = windows()[1]
  open({ sender: parent.webContents }, { ...input, id: 'batch-2' })
  const child = windows()[2]
  expect(previous.isDestroyed()).toBe(true)
  expect(() => data({ sender: previous.webContents })).toThrow('window')
  expect(data({ sender: child.webContents }).id).toBe('batch-2')
  expect(parent.listenerCount('closed')).toBe(1)
  parent.destroy()
  expect(child.isDestroyed()).toBe(true)
  expect(() => data({ sender: child.webContents })).toThrow('window')
})


it('reads versioned live data from the owning run and keeps finished card results independent', () => {
  const parent = new BrowserWindow()
  const progress = new ParallelAgentsProgressStore()
  const pending = { ...input, result: undefined, runId: 'run-a' }
  progress.track('run-a', parseParallelAgentsView(pending)!)
  progress.track('run-b', parseParallelAgentsView(pending)!)
  registerParallelAgentsWindow({ getMainWindow: () => parent, loadRenderer: vi.fn(), icon: '', progress })
  const open = ipc.handlers.get('parallel-agents:open')!
  const data = ipc.handlers.get('parallel-agents:data')!
  expect(() => open({ sender: parent.webContents }, { ...pending, runId: undefined })).toThrow('unavailable')
  expect(() => open({ sender: parent.webContents }, { ...pending, runId: 'missing' })).toThrow('unavailable')
  open({ sender: parent.webContents }, pending)
  const sender = windows()[1].webContents
  expect(data({ sender })).toMatchObject({ revision: 0, finished: false })
  expect(data({ sender }, 0)).toBeNull()
  progress.update('run-b', input.id, 0, { state: 'completed', report: 'Other run' })
  expect(data({ sender }, 0)).toBeNull()
  progress.update('run-a', input.id, 0, { state: 'running' })
  expect(data({ sender }, 0)).toMatchObject({ revision: 1, finished: false, agents: [{ state: 'running' }] })
  progress.update('run-a', input.id, 0, { state: 'completed', report: 'Live result' })
  expect(data({ sender }, 1)).toMatchObject({ revision: 2, finished: true, agents: [{ report: 'Live result' }] })
  open({ sender: parent.webContents }, { ...input, runId: 'run-a' })
  expect(data({ sender: windows()[2].webContents }).agents[0].report).toBe('Done')
})


it('lets only the main window poll existing, run-scoped progress with version checks', () => {
  const parent = new BrowserWindow()
  const progress = new ParallelAgentsProgressStore()
  registerParallelAgentsWindow({ getMainWindow: () => parent, loadRenderer: vi.fn(), icon: '', progress })
  const read = ipc.handlers.get('parallel-agents:progress')!
  const event = { sender: parent.webContents }
  expect(read(event, 'missing', input.id)).toBeNull()
  expect(progress.get('missing', input.id)).toBeUndefined()
  expect(() => read({ sender: {} }, 'run-a', input.id)).toThrow('owner')
  for (const [run, id] of [[null, input.id], ['run-a', ''], ['run-a', 1]]) {
    expect(() => read(event, run, id)).toThrow('identity')
  }
  progress.track('run-a', parseParallelAgentsView({ ...input, result: undefined })!)
  progress.track('run-b', parseParallelAgentsView({ ...input, result: undefined })!)
  expect(read(event, 'run-a', input.id)).toMatchObject({ revision: 0, finished: false })
  expect(read(event, 'run-a', input.id, 0)).toBeNull()
  progress.update('run-b', input.id, 0, { state: 'completed', report: 'Other run' })
  expect(read(event, 'run-a', input.id, 0)).toBeNull()
  ipc.handlers.get('parallel-agents:open')!(event, { ...input, runId: 'run-a', result: undefined })
  expect(() => read({ sender: windows()[1].webContents }, 'run-a', input.id)).toThrow('owner')
  progress.update('run-a', input.id, 0, { state: 'completed', report: 'Current run' })
  expect(read(event, 'run-a', input.id, 0)).toMatchObject({ finished: true, agents: [{ report: 'Current run' }] })
  parent.destroy()
  expect(() => read(event, 'run-a', input.id)).toThrow('owner')
})

it('follows a completed batch until apply, without attaching stale cards to a different workspace', () => {
  const parent = new BrowserWindow()
  const progress = new ParallelAgentsProgressStore()
  registerParallelAgentsWindow({ getMainWindow: () => parent, loadRenderer: vi.fn(), icon: '', progress })
  const parameters = JSON.stringify({ tasks: ['Edit'], workspace_mode: 'isolated' })
  const live = progress.track('run', parseParallelAgentsView({ id: input.id, parameters })!)
  progress.update('run', input.id, 0, { state: 'completed', workspaceId: 'w', workspaceStatus: 'active' })
  const open = (workspaceId: string) => {
    const workspace = { workspaceId, taskId: 't', baseHead: 'a'.repeat(40), changedFiles: ['x.ts'], status: 'active' }
    const result = JSON.stringify({ success: true, workspace_mode: 'isolated', results: [{ index: 0, agentId: 'a', state: 'completed', workspace }] })
    ipc.handlers.get('parallel-agents:open')!({ sender: parent.webContents }, { id: input.id, runId: 'run', parameters, result })
  }
  const read = ipc.handlers.get('parallel-agents:data')!
  open('w')
  const event = { sender: windows()[1].webContents }
  const revision = read(event).revision
  progress.updateWorkspace(live, 0, { workspaceId: 'w', workspaceStatus: 'applied', changedFiles: ['x.ts'] })
  expect(read(event, revision)).toMatchObject({ agents: [{ workspaceStatus: 'applied' }] })
  open('stale')
  expect(read({ sender: windows()[2].webContents })).toMatchObject({ agents: [{ workspaceStatus: 'unavailable' }] })
})
