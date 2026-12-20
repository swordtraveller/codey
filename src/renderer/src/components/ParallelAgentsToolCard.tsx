import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AssistantMessageBlock } from '../../../shared/types'
import type { ParallelAgentsViewData } from '../../../shared/parallel-agents-view'
import { LazyDetails } from './LazyDetails'

export function ParallelAgentsToolCard({ block, snapshot, runId }: {
  block: Extract<AssistantMessageBlock, { type: 'function_call' }>
  runId?: string
  snapshot: ParallelAgentsViewData
}): React.JSX.Element {
  const { t } = useTranslation()
  const [error, setError] = useState(false)
  const [opening, setOpening] = useState(false)
  const completed = snapshot.agents.filter((agent) => agent.state === 'completed').length
  const open = async (): Promise<void> => {
    setError(false)
    setOpening(true)
    try { await window.codey.openParallelAgents({ id: block.id, runId, parameters: block.parameters, result: block.result, resultError: block.resultError }) }
    catch { setError(true) }
    finally { setOpening(false) }
  }
  return <div className="parallel-agents-tool-card">
    <div className="parallel-agents-card-bar">
      <span><strong>{block.name}</strong><span className="parallel-agents-card-count">{t('parallelAgentsProgress', { completed, total: snapshot.agents.length })}</span></span>
      <button type="button" disabled={opening} onClick={() => void open()}>{t('parallelAgentsOpen')} <span aria-hidden="true">↗</span></button>
    </div>
    {error && <p className="tool-preview-error" role="alert">{t('parallelAgentsOpenError')}</p>}
    <LazyDetails className="function-call" summary={t('parallelAgentsRaw')}>
      {() => <>
        <div className="tool-output-section"><span>{t('toolParameters')}</span><pre>{block.parameters}</pre></div>
        {block.result !== undefined && <div className="tool-output-section"><span>{t('toolResult')}</span><pre>{block.result}</pre></div>}
      </>}
    </LazyDetails>
  </div>
}
