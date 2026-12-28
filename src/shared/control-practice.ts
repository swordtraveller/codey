export type ProposedEdit =
  | { type: 'typeText'; text: string }
  | { type: 'lineBreak' }
  | { type: 'pressKey'; key: 'Backspace' | 'Delete' | 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End' }

export type PracticeMode = 'lines' | 'edit'
export type PracticeSnapshot = { text: string; caret: number }
export type PracticeStep = {
  edit: ProposedEdit
  before: PracticeSnapshot
  after: PracticeSnapshot
}
export type PracticeOutcome = 'verified' | 'stopped' | 'interrupted'
export type PracticeEvent = { id: string } & (
  | { type: 'step'; sequence: number; expires: number; step: PracticeStep }
  | { type: 'stopping' }
  | { type: 'ended'; outcome: PracticeOutcome; stopMs?: number }
)
