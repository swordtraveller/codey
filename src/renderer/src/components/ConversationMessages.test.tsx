import React, { Fragment, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { AssistantMessageBlock, ChatMessage, DevelopmentProgressUpdate } from '../../../shared/types'
import type { ConversationRenderRow } from '../conversation-render-rows'
import { clearDevelopmentProgress, updateDevelopmentProgress } from '../development-progress-store'
import { ConversationMessages } from './ConversationMessages'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@fluentui/react-components', () => ({ Button: ({ children }: { children: ReactNode }) => <button>{children}</button> }))
vi.mock('./CodeReadMarkdown', () => ({ CodeReadMarkdown: () => null }))
// Render every row through the production callback without browser layout/virtualization.
vi.mock('../ConversationHistory', () => ({ ConversationHistory: ({ rows, renderRow }: {
  rows: ConversationRenderRow[]; renderRow: (row: ConversationRenderRow) => ReactNode
}) => <>{rows.map(row => <Fragment key={row.id}>{renderRow(row)}</Fragment>)}</> }))

const block: Extract<AssistantMessageBlock, { type: 'function_call' }> = {
  type: 'function_call', id: 'call-1', name: 'parallel_agents', parameters: JSON.stringify({ tasks: ['Inspect runtime', 'Inspect UI'] }),
}
const messages: ChatMessage[] = [{ id: 'user', role: 'user', content: 'Review',
  turn: { runId: 'run-1', startedAt: 1000, result: 'processing' } }]
const update = (value: DevelopmentProgressUpdate) => updateDevelopmentProgress({ projectId: 'project', conversationId: 'conversation', update: value })
const render = (history = messages) => renderToStaticMarkup(<ConversationMessages messages={history}
  projectId="project" conversationId="conversation" scrollContainerRef={{ current: null }} shouldStickToBottom={false}
  pagination={{ hasOlder: false, loading: false, loadOlder: async () => undefined }} />)
afterEach(() => clearDevelopmentProgress('project:conversation'))

it('keeps the visualization entry visible after a tool call leaves the stream, before any child result', () => {
  update({ type: 'replace-stream', blocks: [block] })
  expect(render()).toContain('parallelAgentsOpen')
  update({ type: 'commit-stream', items: [{ type: 'block', block }] })
  expect(block.result).toBeUndefined()
  expect(render()).toContain('parallelAgentsOpen')
  expect(render()).toContain('parallel-agents-tool-card')
})

it('keeps completed result cards available and leaves old incomplete calls without a live entry', () => {
  const result = JSON.stringify({ success: true, results: [
    { index: 0, agentId: 'a', state: 'completed' }, { index: 1, agentId: 'b', state: 'completed' },
  ] })
  update({ type: 'append', items: [{ type: 'block', block: { ...block, result } }] })
  expect(render()).toContain('parallelAgentsOpen')
  clearDevelopmentProgress('project:conversation')
  expect(render([...messages, { id: 'old', role: 'assistant', content: '', blocks: [block] }])).not.toContain('parallelAgentsOpen')
})
