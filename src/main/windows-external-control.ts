import { isSafeExternalEditorText, externalEditorDocumentLimit } from '../shared/external-editor'
import type { ExternalControlAdapter, ExternalControlVerification } from './external-control-session'

const supportedEditClasses = new Set([
  'edit', 'richedit20w', 'richedit50w', 'richeditd2d', 'richeditd2dpt',
])

export function isSupportedWindowsEditClass(className: string): boolean {
  return supportedEditClasses.has(className.toLowerCase()) ||
    /^windowsforms\d+\.edit(?:\.[a-z0-9_-]+)+$/i.test(className)
}

export type WindowsEditSnapshot = {
  targetId: string
  windowHandle: string
  processId: number
  threadId: number
  title: string
  focusHandle: string
  focusThreadId: number
  className: string
  automationId: string
  text: string
  caret: number
  selectionStart: number
  selectionEnd: number
  foreground: boolean
  visible: boolean
  enabled: boolean
  editable: boolean
  password: boolean
}

export type NativeBridge = {
  observe(targetId: string, signal: AbortSignal): Promise<WindowsEditSnapshot>
  typeText(snapshot: WindowsEditSnapshot, text: string, signal: AbortSignal): Promise<void>
}

function bound(snapshot: WindowsEditSnapshot | null | undefined, targetId: string): boolean {
  if (!snapshot || typeof snapshot !== 'object' || typeof targetId !== 'string') return false
  const identity = targetId.split(':')
  if (identity.length !== 4 || identity.some(part => !/^\d+$/.test(part)) || identity[0] === '0') return false
  return snapshot.targetId === targetId && snapshot.windowHandle === identity[0] && snapshot.windowHandle !== '0' &&
    Number.isSafeInteger(snapshot.processId) && snapshot.processId > 0 && snapshot.processId === Number(identity[1]) &&
    Number.isSafeInteger(snapshot.threadId) && snapshot.threadId > 0 && snapshot.threadId === Number(identity[2]) &&
    Number.isSafeInteger(snapshot.focusThreadId) && snapshot.focusThreadId > 0 &&
    typeof snapshot.title === 'string' && snapshot.title.length > 0 &&
    typeof snapshot.focusHandle === 'string' && snapshot.focusHandle !== '0' && /^\d+$/.test(snapshot.focusHandle) &&
    typeof snapshot.className === 'string' && isSupportedWindowsEditClass(snapshot.className) &&
    typeof snapshot.automationId === 'string' && typeof snapshot.text === 'string' &&
    snapshot.foreground === true && snapshot.visible === true && snapshot.enabled === true &&
    snapshot.editable === true && snapshot.password === false &&
    snapshot.text.length <= externalEditorDocumentLimit && Number.isInteger(snapshot.caret) &&
    snapshot.caret >= 0 && snapshot.caret <= snapshot.text.length &&
    snapshot.selectionStart === snapshot.selectionEnd && snapshot.caret === snapshot.selectionStart
}

function sameBoundControl(before: WindowsEditSnapshot, current: WindowsEditSnapshot): boolean {
  return before.targetId === current.targetId && before.windowHandle === current.windowHandle &&
    before.processId === current.processId && before.threadId === current.threadId &&
    before.focusHandle === current.focusHandle && before.focusThreadId === current.focusThreadId &&
    before.className === current.className && before.automationId === current.automationId
}

function expectedText(before: WindowsEditSnapshot, text: string): string {
  return before.text.slice(0, before.caret) + text + before.text.slice(before.caret)
}

export function createWindowsExternalControlAdapter(native: NativeBridge): ExternalControlAdapter<WindowsEditSnapshot> {
  return {
    observe: (targetId, signal) => native.observe(targetId, signal),
    isReady: (snapshot, targetId) => bound(snapshot, targetId),
    sameInputContext: (before, current) => bound(before, before.targetId) && bound(current, before.targetId) &&
      sameBoundControl(before, current) && before.title === current.title && before.text === current.text &&
      before.caret === current.caret && before.selectionStart === current.selectionStart &&
      before.selectionEnd === current.selectionEnd,
    async dispatch(snapshot, action, signal) {
      signal.throwIfAborted()
      if (!bound(snapshot, snapshot.targetId) || action.type !== 'typeText' || !isSafeExternalEditorText(action.text) ||
          snapshot.text.length + action.text.length > externalEditorDocumentLimit) {
        throw new Error('Windows edit action rejected')
      }
      await native.typeText(snapshot, action.text, signal)
    },
    verify(before, action, after): ExternalControlVerification {
      if (!bound(before, before.targetId) || !bound(after, before.targetId) ||
          !sameBoundControl(before, after) || action.type !== 'typeText' || !isSafeExternalEditorText(action.text)) return 'uncertain'
      const expected = expectedText(before, action.text)
      return after.text === expected && after.caret === before.caret + action.text.length &&
        after.selectionStart === after.caret && after.selectionEnd === after.caret ? 'verified' : 'mismatch'
    },
  }
}
