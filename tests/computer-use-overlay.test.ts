import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComputerUseOverlay } from '../src/main/computer-use-overlay'

const state = vi.hoisted(() => ({ cursor: { x: 0, y: 0 }, creates: [] as unknown[] }))
vi.mock('electron', () => ({
  screen: { getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  BrowserWindow: class {
    visible = false
    destroyed = false
    webContents = { executeJavaScript: vi.fn(async () => {} ) }
    options: unknown
    constructor(options: unknown) { this.options = options; state.creates.push(this) }
    once = vi.fn()
    loadURL = vi.fn(async () => {})
    setIgnoreMouseEvents = vi.fn()
    setAlwaysOnTop = vi.fn()
    setContentProtection = vi.fn()
    setPosition = vi.fn()
    setSize = vi.fn()
    isDestroyed = () => this.destroyed
    isVisible = () => this.visible
    showInactive = vi.fn(() => { this.visible = true })
    hide = vi.fn(() => { this.visible = false })
    destroy = vi.fn(() => { this.destroyed = true; this.visible = false })
  },
}))

describe('Computer Use desktop HUD and target border', () => {
  let overlay: ComputerUseOverlay
  beforeEach(() => { vi.useFakeTimers(); state.creates.length = 0; overlay = new ComputerUseOverlay() })
  afterEach(() => { overlay.dispose(); vi.useRealTimers() })

  it('shows a click-through HUD and a border around the observed target', async () => {
    overlay.begin('run')
    await vi.advanceTimersByTimeAsync(0)
    overlay.update('run', { phase: 'thinking', target: { left: 40, top: 50, right: 640, bottom: 450, title: '画图' } })
    const [hud, border] = state.creates as any[]
    expect(state.creates).toHaveLength(2)
    expect(hud.options).toMatchObject({ focusable: false, transparent: true, skipTaskbar: true })
    expect(border.options).toMatchObject({ focusable: false, transparent: true, skipTaskbar: true })
    expect(hud.setPosition).toHaveBeenCalledWith(780, 0)
    expect(border.setPosition).toHaveBeenCalledWith(40, 50)
    expect(border.setSize).toHaveBeenCalledWith(600, 400)
    expect(hud.showInactive).toHaveBeenCalled()
    expect(border.showInactive).toHaveBeenCalled()
    expect(hud.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('phase-thinking'))
    expect(border.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('border-only'))
  })

  it('switches between thinking, acting and completion without moving the cursor', async () => {
    overlay.begin('run')
    await vi.advanceTimersByTimeAsync(0)
    const [hud, border] = state.creates as any[]
    overlay.update('run', { phase: 'acting', target: { left: 1, top: 2, right: 101, bottom: 202, title: '计算器' } })
    expect(hud.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('phase-acting'))
    expect(hud.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('正在操作'))
    overlay.finish('run', true)
    expect(hud.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('phase-completed'))
    expect(border.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('phase-completed'))
    vi.advanceTimersByTime(5000)
    expect(hud.destroy).toHaveBeenCalledOnce()
    expect(border.destroy).toHaveBeenCalledOnce()
  })

  it('hides both layers during screenshots and immediately on failure', async () => {
    overlay.begin('run')
    await vi.advanceTimersByTimeAsync(0)
    const [hud, border] = state.creates as any[]
    const resume = overlay.suspendForCapture()
    expect(hud.hide).toHaveBeenCalled()
    expect(border.hide).toHaveBeenCalled()
    resume()
    expect(hud.showInactive).toHaveBeenCalled()
    overlay.finish('run', false)
    expect(hud.destroy).toHaveBeenCalledOnce()
    expect(border.destroy).toHaveBeenCalledOnce()
  })
})
