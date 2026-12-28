import type { PracticeSnapshot, PracticeEvent } from '../../shared/control-practice'

function matches(pad: HTMLTextAreaElement, expected: PracticeSnapshot): boolean {
  return pad.isConnected && !pad.disabled && !pad.readOnly && pad.ownerDocument.hasFocus() &&
    pad.ownerDocument.activeElement === pad && pad.value === expected.text &&
    pad.selectionStart === expected.caret && pad.selectionEnd === expected.caret
}

/** No global keyboard events. Check, edit and read back the same element synchronously. */
export function editPracticePad(pad: HTMLTextAreaElement, event: Extract<PracticeEvent, { type: 'step' }>): boolean {
  const { before, after, edit } = event.step
  if (Date.now() >= event.expires || !matches(pad, before)) return false
  const pos = before.caret
  if (edit.type === 'pressKey') {
    switch (edit.key) {
      case 'Home': {
        const start = pad.value.lastIndexOf('\n', pos - 1) + 1
        pad.setSelectionRange(start, start)
        break
      }
      case 'ArrowLeft':
        if (!pos) return false
        pad.setSelectionRange(pos - 1, pos - 1)
        break
      case 'Backspace':
        if (!pos) return false
        pad.setRangeText('', pos - 1, pos, 'end')
        break
      default: return false
    }
  } else if (edit.type === 'lineBreak' || edit.type === 'typeText') {
    pad.setRangeText(edit.type === 'lineBreak' ? '\n' : edit.text, pos, pos, 'end')
  } else return false
  return matches(pad, after)
}
