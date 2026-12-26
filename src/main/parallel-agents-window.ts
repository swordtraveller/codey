import { BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { parallelAgentsProgress, type ParallelAgentsProgressStore } from './parallel-agents-progress'
import { parseParallelAgentsView, type ParallelAgentsViewData, type ParallelAgentsViewInput } from '../shared/parallel-agents-view'

type Options = {
  getMainWindow: () => BrowserWindow | null
  loadRenderer: (window: BrowserWindow, query: Record<string, string>) => void
  icon: string
  progress?: ParallelAgentsProgressStore
}

export function registerParallelAgentsWindow({ getMainWindow, loadRenderer, icon, progress = parallelAgentsProgress }: Options): void {
  let current: { window: BrowserWindow; data: ParallelAgentsViewData } | undefined
  ipcMain.handle('parallel-agents:open', (event, input: ParallelAgentsViewInput) => {
    const parent = getMainWindow()
    if (!parent || parent.isDestroyed() || event.sender !== parent.webContents) throw new Error('Invalid parallel-agents owner')
    let data = parseParallelAgentsView(input)
    if (!data) throw new Error('Invalid parallel-agents result')
    const live = typeof input.runId === 'string' ? progress.get(input.runId, data.id) : undefined
    if (!data.finished) {
      if (!live) throw new Error('Parallel-agents run is unavailable')
      data = live
    } else if (data.agents.some(agent => agent.workspaceStatus === 'active')) {
      // A completed call ID alone is not unique across provider retries.
      if (live && live.agents.length === data.agents.length &&
          data.agents.every((agent, index) => agent.workspaceId === live.agents[index].workspaceId)) {
        data = live
      } else {
        for (const agent of data.agents) {
          if (agent.workspaceStatus === 'active') agent.workspaceStatus = 'unavailable'
        }
      }
    }
    if (current && !current.window.isDestroyed()) current.window.destroy()
    const window = new BrowserWindow({
      parent, width: 860, height: 660, minWidth: 480, minHeight: 380,
      title: 'Codey · Parallel agents', icon, autoHideMenuBar: true, backgroundColor: '#f7f7f5',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: join(__dirname, '../preload/index.js') },
    })
    current = { window, data }
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (navigation) => navigation.preventDefault())
    const close = (): void => { if (!window.isDestroyed()) window.destroy() }
    parent.once('closed', close)
    window.once('closed', () => {
      parent.removeListener('closed', close)
      if (current?.window === window) current = undefined
    })
    loadRenderer(window, { view: 'parallel-agents' })
  })
  // Cards can read only runtime-owned snapshots; reads never create batches.
  ipcMain.handle('parallel-agents:progress', (event, runId: string, id: string, revision?: number) => {
    const parent = getMainWindow()
    if (!parent || parent.isDestroyed() || event.sender !== parent.webContents) throw new Error('Invalid parallel-agents owner')
    if (typeof runId !== 'string' || !runId || typeof id !== 'string' || !id) throw new Error('Invalid parallel-agents identity')
    const data = progress.get(runId, id)
    return !data || data.revision === revision ? null : data
  })
  ipcMain.handle('parallel-agents:data', (event, revision?: number) => {
    if (!current || current.window.isDestroyed() || event.sender !== current.window.webContents) throw new Error('Invalid parallel-agents window')
    return current.data.revision === revision ? null : current.data
  })
}
