import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) } }))
vi.mock('../src/main/screenshot', () => ({
  encodeScreenshot: () => ({
    attachment: { id: 'frame-image', name: 'frame.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
    width: 100,
    height: 80,
    imageBytes: 1,
  }),
}))

import { ComputerUseToolProvider } from '../src/main/computer-use-provider'
import type { ComputerUseDesktop, ComputerUseDesktopRequest } from '../src/main/windows-computer-use-desktop'
import type { ToolCall } from '../src/main/tools'

const target = {
  key: '123:456:789:1000', title: 'Test window', app: 'test-app', pid: 456,
  left: 10, top: 20, right: 210, bottom: 180, foreground: true,
}

class FakeDesktop implements ComputerUseDesktop {
  calls: ComputerUseDesktopRequest[] = []
  observeCount = 0
  failObserveAt?: number
  controls = 'Window: Test window'

  async request<T>(request: ComputerUseDesktopRequest, _signal: AbortSignal): Promise<T> {
    this.calls.push(request)
    if (request.operation === 'observe') {
      this.observeCount++
      if (this.observeCount === this.failObserveAt) throw new Error('capture unavailable')
      return {
        target,
        title: target.title,
        controls: this.controls,
        png: 'AA==',
        screenshotWidth: 100,
        screenshotHeight: 80,
        controlCount: 1,
        screenshotMs: 1,
        accessibilityMs: 1,
      } as T
    }
    return { operation: request.operation, targetId: target.key, x: 0, y: 0, count: 1 } as T
  }

  async close(): Promise<void> {}
}

function call(name: string, args: Record<string, unknown>): ToolCall {
  return { id: 'tool-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

const point = { target_id: target.key, x: 20, y: 30 }

describe('ComputerUseToolProvider', () => {
  let desktop: FakeDesktop
  let provider: ComputerUseToolProvider

  beforeEach(() => {
    desktop = new FakeDesktop()
    provider = new ComputerUseToolProvider(desktop, [42])
  })

  it('registers only general desktop capabilities', () => {
    const names = provider.tools.map((tool) => (tool as { function: { name: string } }).function.name)
    expect(names).toEqual([
      'computer_observe', 'computer_list_windows', 'computer_focus_window', 'computer_move',
      'computer_click', 'computer_scroll', 'computer_drag', 'computer_type', 'computer_key',
      'computer_hotkey', 'computer_wait',
    ])
    expect(names.some((name) => /paint|calculator|browser|night.?light/i.test(name))).toBe(false)
  })

  it('requires a fresh observation and rejects a target mismatch or out-of-frame point', async () => {
    await expect(provider.execute(call('computer_click', { ...point }), new AbortController().signal))
      .rejects.toThrow('Observe the selected target')
    expect(desktop.calls).toHaveLength(0)

    await provider.prepare(new AbortController().signal)
    await expect(provider.execute(call('computer_click', { ...point, target_id: 'other' }), new AbortController().signal))
      .rejects.toThrow('Observe the selected target')
    await provider.prepare(new AbortController().signal)
    await expect(provider.execute(call('computer_click', { ...point, x: 100 }), new AbortController().signal))
      .rejects.toThrow('between 0 and 99')
  })

  it('captures the whole-desktop frame via the injected display provider and maps actions to display bounds', async () => {
    const displayCapture = vi.fn(async () => ({
      image: { isEmpty: () => false } as never,
      bounds: { left: 0, top: 0, right: 1920, bottom: 1080 },
    }))
    desktop.request = async <T>(request: ComputerUseDesktopRequest, _signal: AbortSignal): Promise<T> => {
      desktop.calls.push(request)
      if (request.operation === 'observe') return {
        target: { key: 'desktop', title: 'Windows desktop', app: 'desktop', pid: 0, left: -1920, top: 0, right: 3840, bottom: 1080, foreground: true },
        title: 'Windows desktop', controls: 'Desktop', png: '', screenshotWidth: 1, screenshotHeight: 1, controlCount: 1, screenshotMs: 1, accessibilityMs: 1,
      } as T
      return { operation: request.operation, targetId: 'desktop', x: 0, y: 0, count: 1 } as T
    }
    provider = new ComputerUseToolProvider(desktop, [42], displayCapture)
    await provider.prepare(new AbortController().signal)
    expect(displayCapture).toHaveBeenCalledTimes(1)
    await provider.execute(call('computer_click', { target_id: 'desktop', x: 50, y: 40 }), new AbortController().signal)
    expect(desktop.calls.find(request => request.operation === 'click')).toMatchObject({
      targetId: 'desktop', expectedBounds: { left: 0, top: 0, right: 1920, bottom: 1080 },
    })
  })

  it('marks only desktop actions and returns to thinking after a native failure', async () => {
    const onOverlay = vi.fn()
    provider = new ComputerUseToolProvider(desktop, [42], undefined, onOverlay)
    const signal = new AbortController().signal
    await provider.prepare(signal)
    await provider.execute(call('computer_observe', { target_id: target.key }), signal)
    expect(onOverlay.mock.calls.every(([update]) => update.phase !== 'acting')).toBe(true)
    await provider.prepare(signal)
    await provider.execute(call('computer_click', { ...point }), signal)
    expect(onOverlay.mock.calls.some(([update]) => update.phase === 'acting')).toBe(true)
    expect(onOverlay.mock.calls.at(-1)?.[0].phase).toBe('thinking')
    await provider.prepare(signal)
    desktop.request = async () => { throw new Error('focus lost') }
    await expect(provider.execute(call('computer_type', { target_id: target.key, text: 'a' }), signal)).rejects.toThrow('focus lost')
    expect(onOverlay.mock.calls.filter(([update]) => update.phase === 'acting')).toHaveLength(2)
    expect(onOverlay.mock.calls.at(-1)?.[0].phase).toBe('thinking')
  })

  it('passes the observed window bounds with coordinates and refreshes after an action', async () => {
    await provider.prepare(new AbortController().signal)
    const result = await provider.execute(call('computer_click', { ...point, button: 'left', count: 1 }), new AbortController().signal)
    expect(JSON.parse(result!)).toMatchObject({ success: true, action: { operation: 'click' } })
    expect(desktop.calls[1]).toMatchObject({
      operation: 'click', hostPids: [42], imageWidth: 100, imageHeight: 80,
      expectedBounds: { left: 10, top: 20, right: 210, bottom: 180 },
    })
    expect(desktop.calls[2]).toMatchObject({ operation: 'observe', targetId: target.key })
  })

  it('requires a fresh model observation before a second Computer Use tool call', async () => {
    await provider.prepare(new AbortController().signal)
    await provider.execute(call('computer_move', { ...point }), new AbortController().signal)
    await expect(provider.execute(call('computer_click', { ...point }), new AbortController().signal))
      .rejects.toThrow('one Computer Use tool per model request')
    expect(desktop.calls.filter(request => request.operation === 'click')).toHaveLength(0)

    await provider.prepare(new AbortController().signal)
    await provider.execute(call('computer_click', { ...point }), new AbortController().signal)
    expect(desktop.calls.filter(request => request.operation === 'click')).toHaveLength(1)
  })

  it('sends each editing action once to the same window and exposes fresh editor contents', async () => {
    const signal = new AbortController().signal
    const edits = [
      { operation: 'type', args: { text: '甲' }, before: '' },
      { operation: 'key', args: { key: 'Enter' }, before: '甲' },
      { operation: 'type', args: { text: '第二行 42' }, before: '甲\n' },
      { operation: 'hotkey', args: { keys: ['Shift', 'ArrowLeft'] }, before: '甲\n第二行 42' },
      { operation: 'type', args: { text: '三' }, before: '甲\n第二行 42' },
    ]
    for (const { operation, args, before } of edits) {
      desktop.controls = `Edit: ${before}`
      expect((await provider.prepare(signal)).controls).toBe(desktop.controls)
      await provider.execute(call(`computer_${operation}`, { target_id: target.key, ...args }), signal)
      expect(desktop.calls.at(-1)).toMatchObject({ operation: 'observe', targetId: target.key })
    }
    desktop.controls = 'Edit: 甲\n第二行 4三'
    expect((await provider.prepare(signal)).controls).toBe(desktop.controls)
    expect(desktop.calls.filter(request => request.operation !== 'observe')).toEqual(
      edits.map(({ operation, args }) => ({ operation, targetId: target.key, hostPids: [42], ...args })),
    )
  })

  it('does not replay input or send another key after the post-action observation fails', async () => {
    desktop.failObserveAt = 2
    await provider.prepare(new AbortController().signal)
    await expect(provider.execute(call('computer_type', { target_id: target.key, text: 'hello' }), new AbortController().signal))
      .rejects.toThrow('capture unavailable')
    await expect(provider.execute(call('computer_key', { target_id: target.key, key: 'Enter' })))
      .rejects.toThrow('one Computer Use tool per model request')
    expect(desktop.calls.map(request => request.operation)).toEqual(['observe', 'type', 'observe'])
  })

  it('enforces text, drag, and wait limits and responds to cancellation', async () => {
    await expect(provider.execute(call('computer_type', { target_id: target.key, text: 'x'.repeat(4001) }), new AbortController().signal))
      .rejects.toThrow('4000 character limit')
    await provider.prepare(new AbortController().signal)
    await expect(provider.execute(call('computer_drag', { target_id: target.key, points: Array.from({ length: 33 }, () => ({ x: 1, y: 1 })) }), new AbortController().signal))
      .rejects.toThrow('between 2 and 32')
    await provider.prepare(new AbortController().signal)
    await expect(provider.execute(call('computer_wait', { milliseconds: 5001 }), new AbortController().signal))
      .rejects.toThrow('between 100 and 5000')

    await provider.prepare(new AbortController().signal)
    const controller = new AbortController()
    const waiting = provider.execute(call('computer_wait', { milliseconds: 5000 }), controller.signal)
    controller.abort()
    await expect(waiting).rejects.toThrow('Computer Use stopped')
  })
})

