export const notepadModes = ['focus', 'single', 'twoLine', 'replace', 'insert', 'takeover'] as const
export type NotepadMode = typeof notepadModes[number]
export const notepadInsertionLimit = 32

export function isSafeInsertion(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0 && text.length <= notepadInsertionLimit &&
    !/[\uD800-\uDFFF]/.test(text) && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)
}

export type PreflightProgress = 'waiting' | 'checking' | `takeoverLine:${number}`
export const nativePreflightResults = [
  'passed', 'verified', 'notEmpty', 'unreadable', 'uncertain', 'changed', 'lost', 'timeout', 'busy',
  'noFocus', 'menuActive', 'wrongRoot', 'wrongProcess', 'disabledField', 'hiddenField', 'threadFocus',
  'notEditor', 'notMultiline', 'protectedEditor', 'tooLong',
  'uiaUnavailable', 'uiaState', 'uiaRole', 'uiaFocus',
] as const
export type PreflightResult = typeof nativePreflightResults[number] | 'failed' | 'stopped'
