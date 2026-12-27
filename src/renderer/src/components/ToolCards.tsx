import type { AssistantMessageBlock } from '../../../shared/types'
import { parseTodoSnapshot } from '../../../shared/todo'
import { parseDagSnapshot } from '../../../shared/dag'
import { TodoToolCard } from './TodoToolCard'
import { DagToolCard } from './DagToolCard'
import { ParallelAgentsToolCard } from './ParallelAgentsToolCard'
import { parseParallelAgentsView } from '../../../shared/parallel-agents-view'

type ToolCardRenderer = (block: Extract<AssistantMessageBlock, { type: 'function_call' }>, runId?: string) => React.JSX.Element | null
const toolCards: Record<string, ToolCardRenderer> = {
  parallel_agents: (block, runId) => {
    if (!runId && block.result === undefined) return null
    const snapshot = parseParallelAgentsView(block)
    return snapshot ? <ParallelAgentsToolCard block={block} snapshot={snapshot} runId={runId} /> : null
  },
  todo: (block) => {
    const snapshot = parseTodoSnapshot(block.result)
    return snapshot ? <TodoToolCard block={block} snapshot={snapshot} /> : null
  },
  dag: (block) => {
    const snapshot = parseDagSnapshot(block.result)
    return snapshot ? <DagToolCard block={block} snapshot={snapshot} /> : null
  },
}

/** Unknown, incomplete or invalid outputs retain the generic tool card. */
export function renderSpecializedToolCard(block: Extract<AssistantMessageBlock, { type: 'function_call' }>, runId?: string): React.JSX.Element | null {
  return toolCards[block.name]?.(block, runId) ?? null
}
