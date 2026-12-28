import { describe, expect, it, vi } from 'vitest'
import type { ExternalEditorProgress } from '../shared/external-editor'
import type { WindowTarget } from './window-observer'
import { ExternalEditorControl } from './external-editor-control'
import { createWindowsExternalControlAdapter, type WindowsEditSnapshot } from './windows-external-control'

const target: WindowTarget = { key: '101:202:303:404', title: 'Editor', app: 'Fixture', pid: 202 }

function snapshot(): WindowsEditSnapshot {
  return {
    targetId: target.key, windowHandle: '101', processId: 202, threadId: 303,
    title: target.title, focusHandle: '505', focusThreadId: 303, className: 'Edit', automationId: 'body',
    text: 'hello world', caret: 5, selectionStart: 5, selectionEnd: 5,
    foreground: true, visible: true, enabled: true, editable: true, password: false,
  }
}

function setup(timing = { readyMs: 100, stableMs: 0, pollMs: 0 }) {
  let current = snapshot()
  const native = {
    observe: vi.fn(async (_targetId: string, signal: AbortSignal) => {
      signal.throwIfAborted()
      return current
    }),
    typeText: vi.fn(async (before: WindowsEditSnapshot, text: string, signal: AbortSignal) => {
      signal.throwIfAborted()
      current = { ...before, text: before.text.slice(0, before.caret) + text + before.text.slice(before.caret),
        caret: before.caret + text.length, selectionStart: before.caret + text.length, selectionEnd: before.caret + text.length }
    }),
  }
  const adapter = createWindowsExternalControlAdapter(native)
  let stop: (() => void) | undefined
  const host = {
    focused: vi.fn(() => true), registerStop: vi.fn((handler: () => void) => { stop = handler; return true }),
    unregisterStop: vi.fn(), send: vi.fn((_id: string, _state: ExternalEditorProgress) => undefined),
  }
  const control = new ExternalEditorControl(async () => [target], adapter, host, timing)
  return { control, host, native, getCurrent: () => current, setCurrent: (value: WindowsEditSnapshot) => { current = value },
    stop: () => stop?.() }
}

describe('External editor short insertion (fake native bridge; no OS input)', () => {
  it('binds one selected target and one exact user-authored insertion, then reads the full result back', async () => {
    const { control, host, native, getCurrent } = setup()
    const [choice] = await control.list('project:conversation')
    expect(choice.label).toBe('Fixture (202) — Editor')
    expect(await control.start('project:conversation', choice.id, '试用-17')).toBe('verified')
    expect(native.typeText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: target.key }), '试用-17', expect.any(AbortSignal))
    expect(getCurrent().text).toBe('hello试用-17 world')
    expect(host.send.mock.calls.map(call => call[1])).toEqual(['waiting', 'checking'])
    expect(host.unregisterStop).toHaveBeenCalledOnce()
    expect(await control.start('project:conversation', choice.id, 'again')).toBe('rejected')
  })

  it('rejects an invalid, expired, or cross-conversation choice before native dispatch', async () => {
    const { control, native } = setup()
    const [choice] = await control.list('project:one')
    expect(await control.start('project:other', choice.id, 'safe')).toBe('rejected')
    const [second] = await control.list('project:one')
    expect(await control.start('project:one', second.id, 'line\nbreak')).toBe('rejected')
    expect(await control.start('project:one', second.id, '😀')).toBe('rejected')
    expect(native.typeText).not.toHaveBeenCalled()
  })

  it('rejects a changed target or editor context before sending any text', async () => {
    const { control, native, setCurrent } = setup()
    const [choice] = await control.list('project:conversation')
    const originalObserve = native.observe.getMockImplementation()!
    let observations = 0
    native.observe.mockImplementation(async (id, signal) => {
      observations++
      if (observations === 2) setCurrent({ ...snapshot(), focusHandle: '606' })
      return originalObserve(id, signal)
    })
    expect(await control.start('project:conversation', choice.id, 'safe')).toBe('rejected')
    expect(native.typeText).not.toHaveBeenCalled()
  })

  it('rejects a window whose title no longer matches the selected target', async () => {
    const { control, native, setCurrent } = setup()
    const [choice] = await control.list('project:conversation')
    setCurrent({ ...snapshot(), title: 'Different window' })
    expect(await control.start('project:conversation', choice.id, 'safe')).toBe('changed')
    expect(native.typeText).not.toHaveBeenCalled()
  })

  it('times out without dispatch when the target never becomes ready', async () => {
    const { control, native, setCurrent } = setup({ readyMs: 0, stableMs: 0, pollMs: 0 })
    setCurrent({ ...snapshot(), foreground: false })
    const [choice] = await control.list('project:conversation')
    expect(await control.start('project:conversation', choice.id, 'safe')).toBe('timeout')
    expect(native.typeText).not.toHaveBeenCalled()
  })

  it('times out if a slow observation crosses the readiness deadline', async () => {
    const { control, native } = setup({ readyMs: 1, stableMs: 0, pollMs: 0 })
    native.observe.mockImplementation(async (_id, signal) => {
      await new Promise(resolve => setTimeout(resolve, 10))
      signal.throwIfAborted()
      return snapshot()
    })
    const [choice] = await control.list('project:conversation')
    expect(await control.start('project:conversation', choice.id, 'safe')).toBe('timeout')
    expect(native.typeText).not.toHaveBeenCalled()
  })

  it('returns stopped when the global stop action is requested while waiting for the target', async () => {
    const waiting = setup({ readyMs: 1_000, stableMs: 5_000, pollMs: 20 })
    waiting.setCurrent({ ...snapshot(), foreground: false })
    const [choice] = await waiting.control.list('project:conversation')
    const result = waiting.control.start('project:conversation', choice.id, 'safe')
    await vi.waitFor(() => expect(waiting.host.send).toHaveBeenCalledWith(choice.id, 'waiting'))
    waiting.stop()
    expect(await result).toBe('stopped')
    expect(waiting.native.typeText).not.toHaveBeenCalled()
    expect(waiting.control.active()).toBe(false)
  })

  it('never reports success when native readback differs from the requested insertion', async () => {
    const { control, native } = setup()
    native.typeText.mockImplementation(async (before, _text, signal) => {
      signal.throwIfAborted()
      native.observe.mockResolvedValue({ ...before, text: before.text + 'wrong', caret: before.caret + 5,
        selectionStart: before.caret + 5, selectionEnd: before.caret + 5 })
    })
    const [choice] = await control.list('project:conversation')
    expect(await control.start('project:conversation', choice.id, 'right')).toBe('notVerified')
  })
})
