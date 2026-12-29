import { BrowserWindow, screen, type Point } from 'electron'
import markup from './computer-use-overlay.html?raw'

export type ComputerUseOverlayPhase = 'thinking' | 'acting' | 'completed' | 'failed'
export type ComputerUseOverlayTarget = { left: number; top: number; right: number; bottom: number; title?: string }
export type ComputerUseOverlayUpdate = { phase: 'thinking' | 'acting'; target?: ComputerUseOverlayTarget }

type Run = { acting: boolean; target?: ComputerUseOverlayTarget }
const completionMs = 5000
const failureMs = 3000
const hudWidth = 360
const hudHeight = 44

/** A small desktop HUD and target-window outline. It never receives input. */
export class ComputerUseOverlay {
  private readonly runs = new Map<string, Run>()
  private hud?: BrowserWindow
  private border?: BrowserWindow
  private ready = false
  private captures = 0
  private currentPhase?: ComputerUseOverlayPhase
  private target?: ComputerUseOverlayTarget
  private completionTimer?: ReturnType<typeof setTimeout>
  private elapsedTimer?: ReturnType<typeof setInterval>
  private startedAt = Date.now()

  begin(runId: string): void {
    clearTimeout(this.completionTimer)
    this.runs.set(runId, { acting: false })
    this.startedAt = Date.now()
    if (!this.hud) this.createWindows()
    this.refresh()
  }

  update(runId: string, update: ComputerUseOverlayUpdate): void {
    const run = this.runs.get(runId)
    if (!run) return
    run.acting = update.phase === 'acting'
    this.currentPhase = update.phase
    if (update.target) run.target = update.target
    this.target = update.target ?? this.target
    this.refresh()
  }

  finish(runId: string, success: boolean): void {
    if (!this.runs.delete(runId)) return
    if (this.runs.size) {
      this.refresh()
      return
    }
    if (!success) {
      this.dispose()
      return
    }
    this.currentPhase = 'completed'
    this.refresh()
    this.completionTimer = setTimeout(() => this.dispose(), completionMs)
  }

  suspendForCapture(): () => void {
    this.captures++
    this.hud?.hide()
    this.border?.hide()
    return () => {
      this.captures = Math.max(0, this.captures - 1)
      this.refresh()
    }
  }

  dispose(): void {
    clearTimeout(this.completionTimer)
    clearInterval(this.elapsedTimer)
    this.completionTimer = undefined
    this.elapsedTimer = undefined
    this.runs.clear()
    const hud = this.hud
    const border = this.border
    this.hud = undefined
    this.border = undefined
    this.ready = false
    this.currentPhase = undefined
    this.target = undefined
    if (hud && !hud.isDestroyed()) hud.destroy()
    if (border && !border.isDestroyed()) border.destroy()
  }

  private createWindows(): void {
    try {
      const hud = this.makeWindow(hudWidth, hudHeight)
      const border = this.makeWindow(100, 100)
      this.hud = hud
      this.border = border
      hud.once('closed', () => { if (this.hud === hud) this.dispose() })
      border.once('closed', () => { if (this.border === border) this.dispose() })
      const ready = (): void => {
        if (this.hud !== hud || this.border !== border) return
        this.ready = true
        this.elapsedTimer = setInterval(() => this.updateElapsed(), 1000)
        this.refresh()
      }
      void Promise.all([hud.loadURL(this.url()), border.loadURL(this.url())]).then(async () => {
        await border.webContents.executeJavaScript("document.body.classList.add('border-only')")
        ready()
      }).catch(() => this.dispose())
    } catch {
      this.dispose()
    }
  }

  private makeWindow(width: number, height: number): BrowserWindow {
    const window = new BrowserWindow({ width, height, show: false, frame: false, transparent: true,
      focusable: false, resizable: false, skipTaskbar: true, hasShadow: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    window.setIgnoreMouseEvents(true, { forward: true })
    window.setAlwaysOnTop(true, 'screen-saver')
    window.setContentProtection(true)
    return window
  }

  private url(): string { return `data:text/html;charset=utf-8,${encodeURIComponent(markup)}` }

  private refresh(): void {
    if (!this.ready || this.captures || !this.hud || !this.border) return
    const phase: ComputerUseOverlayPhase = this.currentPhase ?? (this.runs.size && [...this.runs.values()].some(run => run.acting) ? 'acting' : 'thinking')
    this.currentPhase = phase
    const label = phase === 'acting' ? this.target?.title ? `Computer Use · 正在操作 ${this.target.title}` : 'Computer Use · 正在操作'
      : phase === 'completed' ? 'Computer Use · 已完成'
        : phase === 'failed' ? 'Computer Use · 已停止'
          : 'Computer Use · 思考中'
    const scriptFor = (borderOnly: boolean): string => `document.body.className='phase-${phase}${borderOnly ? ' border-only' : ''}';document.getElementById('label').textContent=${JSON.stringify(label)}`
    if (!this.hud.isDestroyed()) void this.hud.webContents.executeJavaScript(scriptFor(false)).catch(() => this.dispose())
    if (!this.border.isDestroyed()) void this.border.webContents.executeJavaScript(scriptFor(true)).catch(() => this.dispose())
    const display = screen.getPrimaryDisplay()
    this.hud.setPosition(display.bounds.x + Math.round((display.bounds.width - hudWidth) / 2), display.bounds.y)
    const target = this.target
    if (target && target.right > target.left && target.bottom > target.top) {
      this.border.setPosition(target.left, target.top)
      this.border.setSize(target.right - target.left, target.bottom - target.top)
      if (!this.border.isVisible()) this.border.showInactive()
    } else {
      this.border.hide()
    }
    if (!this.hud.isVisible()) this.hud.showInactive()
    this.updateElapsed()
  }

  private updateElapsed(): void {
    if (!this.ready || !this.hud || this.hud.isDestroyed()) return
    const seconds = Math.floor(Math.max(0, Date.now() - this.startedAt) / 1000)
    const value = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
    void this.hud.webContents.executeJavaScript(`document.getElementById('elapsed').textContent=${JSON.stringify(value)}`).catch(() => this.dispose())
  }
}

export const computerUseOverlay = new ComputerUseOverlay()
