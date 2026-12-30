import { modelUsageTotal } from './model-usage'
import type { TaskRunEvent } from './task-run'
import type { ConversationTurnRecord } from './types'

export function turnOutcome(stopped?: boolean, error?: string): { result: Exclude<ConversationTurnRecord['result'], 'processing'>; error?: string } {
  if (stopped) return { result: 'stopped' }
  if (!error) return { result: 'normal' }
  return { result: /timed out|timeout|超时/i.test(error) ? 'timeout' : 'other', error }
}

/** Each attempt reports cumulative usage. Only its last terminal event counts. */
export function turnTokenUsage(events: readonly TaskRunEvent[], runId: string): ConversationTurnRecord['tokenUsage'] {
  const calls = new Map<string, number | undefined>()
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.runId !== runId) continue
    if (event.type === 'run-started') break
    if (event.type !== 'model-call' || calls.has(event.callId)) continue
    calls.set(event.callId, event.phase !== 'started' && event.usage ? modelUsageTotal(event.usage) : undefined)
  }
  let totalTokens = 0
  let partial = false
  for (const count of calls.values()) {
    if (count === undefined) partial = true
    else totalTokens += count
  }
  if (!calls.size) return undefined
  if (partial && !totalTokens) return undefined
  return { totalTokens, partial }
}
