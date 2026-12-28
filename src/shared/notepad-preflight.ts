export type NotepadMode = 'focus' | 'single' | 'twoLine' | 'replace'
export type PreflightProgress = 'waiting' | 'checking'
export const nativePreflightResults = [
  'passed', 'verified', 'notEmpty', 'unreadable', 'uncertain', 'changed', 'lost', 'timeout', 'busy',
  'noFocus', 'menuActive', 'wrongRoot', 'wrongProcess', 'disabledField', 'hiddenField', 'threadFocus',
  'notEditor', 'notMultiline', 'protectedEditor',
  'uiaUnavailable', 'uiaState', 'uiaRole', 'uiaFocus',
] as const
export type PreflightResult = typeof nativePreflightResults[number] | 'failed' | 'stopped'
