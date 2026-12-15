import { shell, type WebContents } from 'electron'
import { log } from './logger'

async function openWebsite(url: string): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return

  try {
    await shell.openExternal(parsed.href)
  } catch (error) {
    log.warn('external-link.open.failed', error)
  }
}

/** Keep renderer-initiated navigation from replacing the application UI. */
export function registerExternalLinkNavigation(webContents: WebContents): void {
  // Programmatic loadURL/loadFile and in-page anchors do not emit will-navigate.
  webContents.on('will-navigate', (event) => {
    event.preventDefault()
    void openWebsite(event.url)
  })
  webContents.on('will-redirect', (event) => {
    event.preventDefault()
    if (event.isMainFrame) void openWebsite(event.url)
  })
  webContents.setWindowOpenHandler(({ url }) => {
    void openWebsite(url)
    return { action: 'deny' }
  })
}
