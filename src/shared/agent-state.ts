export const agentStates = ['running', 'completed', 'failed', 'cancelled', 'timeout', 'parent_terminated', 'budget_exhausted'] as const
export type AgentState = typeof agentStates[number]
