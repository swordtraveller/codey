export const taskStates = ['queued', 'blocked', 'running', 'completed', 'failed', 'cancelled', 'timed_out'] as const
export type TaskState = typeof taskStates[number]

export function isTaskTerminal(state: TaskState): boolean {
  return state === 'blocked' || state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'timed_out'
}
