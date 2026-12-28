import { describe, expect, it, vi } from 'vitest'
import { ComputerUseCoordinator } from './computer-use-coordinator'
import { ExternalControlSession } from './external-control-session'
import { createWindowsExternalControlAdapter, isSupportedWindowsEditClass, type WindowsEditSnapshot } from './windows-external-control'

function snapshot(): WindowsEditSnapshot {
  return {
    targetId: '101:202:303:404', windowHandle: '101', processId: 202, threadId: 303,
    title: 'Editor', focusHandle: '505', focusThreadId: 303, className: 'Edit', automationId: 'body',
    text: 'hello world', caret: 5, selectionStart: 5, selectionEnd: 5,
    foreground: true, visible: true, enabled: true, editable: true, password: false,
  }
}

function setup() {
  let current = snapshot()
  const native = {
    observe: vi.fn(async (_targetId: string, signal: AbortSignal) => {
      signal.throwIfAborted()
      return current
    }),
    typeText: vi.fn(async (_before: WindowsEditSnapshot, _text: string, signal: AbortSignal) => {
      signal.throwIfAborted()
    }),
  }
  const adapter = createWindowsExternalControlAdapter(native)
  const session = new ExternalControlSession(adapter, new ComputerUseCoordinator())
  session.authorize('grant', 'conversation', current.targetId)
  session.start('task', 'grant', 'conversation')
  return { current, native, adapter, session, setCurrent: (next: WindowsEditSnapshot) => { current = next } }
}

describe('Windows external control adapter (fake native bridge; no OS input)', () => {
  it('accepts WinForms TextBox native class names but not other WinForms controls', () => {
    expect(isSupportedWindowsEditClass('WindowsForms10.EDIT.app.0.2bf8098_r8_ad1')).toBe(true)
    expect(isSupportedWindowsEditClass('WindowsForms10.BUTTON.app.0.2bf8098_r8_ad1')).toBe(false)
    expect(isSupportedWindowsEditClass('WindowsForms10.EDITX.app.0.2bf8098_r8_ad1')).toBe(false)
    expect(isSupportedWindowsEditClass('WindowsForms10.EDIT')).toBe(false)
  })

  it('accepts only a foreground, accessible, enabled, non-password edit with a collapsed caret', () => {
    const adapter = createWindowsExternalControlAdapter({
      observe: vi.fn(), typeText: vi.fn(),
    })
    const ready = snapshot()
    expect(adapter.isReady(ready, ready.targetId)).toBe(true)
    expect(adapter.isReady({ ...ready, className: 'WindowsForms10.EDIT.app.0.2bf8098_r8_ad1' }, ready.targetId)).toBe(true)
    expect(adapter.isReady({ ...ready, foreground: false }, ready.targetId)).toBe(false)
    expect(adapter.isReady({ ...ready, password: true }, ready.targetId)).toBe(false)
    expect(adapter.isReady({ ...ready, editable: false }, ready.targetId)).toBe(false)
    expect(adapter.isReady({ ...ready, selectionStart: 4 }, ready.targetId)).toBe(false)
    expect(adapter.isReady(ready, 'another-target')).toBe(false)
    expect(adapter.isReady({ ...ready, className: 'Button' }, ready.targetId)).toBe(false)
    expect(adapter.isReady({ ...ready, windowHandle: '999' }, ready.targetId)).toBe(false)
    expect(adapter.isReady({ ...ready, text: undefined as unknown as string }, ready.targetId)).toBe(false)
  })

  it('requires the exact window, process, focused control, title, text and caret to remain unchanged before dispatch', () => {
    const adapter = createWindowsExternalControlAdapter({ observe: vi.fn(), typeText: vi.fn() })
    const before = snapshot()
    expect(adapter.sameInputContext(before, { ...before })).toBe(true)
    expect(adapter.sameInputContext(before, { ...before, focusHandle: '606' })).toBe(false)
    expect(adapter.sameInputContext(before, { ...before, processId: 999 })).toBe(false)
    expect(adapter.sameInputContext(before, { ...before, title: 'Other window' })).toBe(false)
    expect(adapter.sameInputContext(before, { ...before, text: 'changed' })).toBe(false)
    expect(adapter.sameInputContext(before, { ...before, caret: 6, selectionStart: 6, selectionEnd: 6 })).toBe(false)
  })

  it('dispatches only short printable BMP text through the bound edit bridge', async () => {
    const { adapter, native } = setup()
    const before = snapshot()
    await adapter.dispatch(before, { type: 'typeText', text: '甲乙' }, new AbortController().signal)
    expect(native.typeText).toHaveBeenCalledExactlyOnceWith(before, '甲乙', expect.any(AbortSignal))
    await expect(adapter.dispatch(before, { type: 'typeText', text: 'line\nbreak' }, new AbortController().signal)).rejects.toThrow()
    await expect(adapter.dispatch(before, { type: 'typeText', text: '😀' }, new AbortController().signal)).rejects.toThrow()
    await expect(adapter.dispatch(before, { type: 'lineBreak' }, new AbortController().signal)).rejects.toThrow()
    await expect(adapter.dispatch(before, { type: 'pressKey', key: 'ArrowLeft' }, new AbortController().signal)).rejects.toThrow()
    expect(native.typeText).toHaveBeenCalledTimes(1)
  })

  it('does not call the native bridge after cancellation', async () => {
    const { adapter, native } = setup()
    const controller = new AbortController()
    controller.abort()
    await expect(adapter.dispatch(snapshot(), { type: 'typeText', text: 'A' }, controller.signal)).rejects.toThrow()
    expect(native.typeText).not.toHaveBeenCalled()
  })

  it('verifies only the exact insertion and resulting caret', () => {
    const adapter = createWindowsExternalControlAdapter({ observe: vi.fn(), typeText: vi.fn() })
    const before = snapshot()
    expect(adapter.verify(before, { type: 'typeText', text: '!' }, {
      ...before, text: 'hello! world', caret: 6, selectionStart: 6, selectionEnd: 6,
    })).toBe('verified')
    expect(adapter.verify(before, { type: 'typeText', text: '!' }, {
      ...before, text: 'hello? world', caret: 6, selectionStart: 6, selectionEnd: 6,
    })).toBe('mismatch')
    expect(adapter.verify(before, { type: 'typeText', text: '!' }, {
      ...before, focusHandle: '606', text: 'hello! world', caret: 6, selectionStart: 6, selectionEnd: 6,
    })).toBe('uncertain')
    expect(adapter.verify(before, { type: 'typeText', text: '!' }, {
      ...before, text: undefined as unknown as string,
    })).toBe('uncertain')
  })

  it('rejects a changed focus before native dispatch and consumes the frame', async () => {
    const { adapter, native, session, setCurrent } = setup()
    const frame = await session.observeFrame('task')
    setCurrent({ ...snapshot(), focusHandle: '606' })
    expect(await session.execute('task', frame, { type: 'typeText', text: 'A' })).toEqual({ state: 'rejected', sequence: 1 })
    expect(native.typeText).not.toHaveBeenCalled()
  })
})
