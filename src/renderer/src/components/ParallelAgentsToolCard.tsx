import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AssistantMessageBlock } from '../../../shared/types'
import type { ParallelAgentsViewData } from '../../../shared/parallel-agents-view'
import { LazyDetails } from './LazyDetails'
import { startParallelAgentsRefresh } from '../parallel-agents-refresh'

export function ParallelAgentsToolCard({ block, snapshot, runId }: {
  block: Extract<AssistantMessageBlock, { type: 'function_call' }>
  runId?: string
  snapshot: ParallelAgentsViewData
}): React.JSX.Element {
  const { t } = useTranslation()
  const [error, setError] = useState(false)
  const [opening, setOpening] = useState(false)
  const [live, setLive] = useState<{ key: string; data: ParallelAgentsViewData } | null>(null)
  const key = JSON.stringify([runId, block.id])
  useEffect(() => {
    if (!runId || snapshot.finished) return
    return startParallelAgentsRefresh({
      read: (revision) => window.codey.getParallelAgentsProgress(runId, block.id, revision),
      onData: (data) => setLive({ key, data }),
      onError: () => undefined,
      isVisible: () => !document.hidden,
      onVisibilityChange: (listener) => {
        document.addEventListener('visibilitychange', listener)
        return () => document.removeEventListener('visibilitychange', listener)
      },
    })
  }, [runId, block.id, snapshot.finished, key])
  const data = !snapshot.finished && live?.key === key ? live.data : snapshot
  const completed = data.agents.filter((agent) => agent.state === 'completed').length
  const open = async (): Promise<void> => {
    setError(false)
    setOpening(true)
    try { await window.codey.openParallelAgents({ id: block.id, runId, parameters: block.parameters, result: block.result, resultError: block.resultError }) }
    catch { setError(true) }
    finally { setOpening(false) }
  }
  return <div className="parallel-agents-tool-card">
    <div className="parallel-agents-card-bar">
      <span><strong>{block.name}</strong><span className="parallel-agents-card-count">{t('parallelAgentsProgress', { completed, total: data.agents.length })}</span>{data.agentProfileName && <span className="parallel-agents-workspace-mode">{t('parallelAgentsProfile', { name: data.agentProfileName })}</span>}{data.workspaceMode === 'isolated' && <span className="parallel-agents-workspace-mode">{t('parallelAgentsWorkspaceIsolated')}</span>}</span>
      <button type="button" disabled={opening} onClick={() => void open()}>{t('parallelAgentsOpen')} <span aria-hidden="true">↗</span></button>
    </div>
    {data.agents.some(agent => agent.acceptanceReview || agent.acceptanceRetrying) && <div className="parallel-agents-acceptance">
      {data.agents.filter(agent => agent.acceptanceReview || agent.acceptanceRetrying).map(agent => <p key={agent.index}>
        {agent.acceptanceRetrying && <strong>{t('parallelAgentsAcceptanceRetrying')}</strong>}
        {agent.acceptanceReview && <><strong>{t('parallelAcceptance_' + agent.acceptanceReview.decision)}</strong>: {agent.acceptanceReview.rationale}
          {agent.acceptanceReview.feedback && <> — {agent.acceptanceReview.feedback}</>}
        </>}
      </p>)}
    </div>}
    {error && <p className="tool-preview-error" role="alert">{t('parallelAgentsOpenError')}</p>}
    <LazyDetails className="function-call" summary={t('parallelAgentsRaw')}>
      {() => <>
        <div className="tool-output-section"><span>{t('toolParameters')}</span><pre>{block.parameters}</pre></div>
        {block.result !== undefined && <div className="tool-output-section"><span>{t('toolResult')}</span><pre>{block.result}</pre></div>}
      </>}
    </LazyDetails>
  </div>
}
