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
    // Completed cards always show their own result, even if a provider reuses a call ID.
    if (!data.finished) {
      data = typeof input.runId === 'string' ? progress.get(input.runId, data.id) ?? null : null
      if (!data) throw new Error('Parallel-agents run is unavailable')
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
  ipcMain.handle('parallel-agents:data', (event, revision?: number) => {
    if (!current || current.window.isDestroyed() || event.sender !== current.window.webContents) throw new Error('Invalid parallel-agents window')
    return current.data.revision === revision ? null : current.data
  })
}
