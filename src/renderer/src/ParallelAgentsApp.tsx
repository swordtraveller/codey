import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ParallelAgentView, ParallelAgentsViewData } from '../../shared/parallel-agents-view'
import { setAppLanguage } from './i18n'
import { isParallelAgentsWindowComplete, PARALLEL_AGENTS_REFRESH_MS, startParallelAgentsRefresh } from './parallel-agents-refresh'

function workspaceStatusKey(status: NonNullable<ParallelAgentView['workspaceStatus']>): string {
  return 'parallelAgentsWorkspaceStatus_' + status
}

export function ParallelAgentsApp(): React.JSX.Element {
  const { t } = useTranslation()
  const [data, setData] = useState<ParallelAgentsViewData | null>(null)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState(0)
  useEffect(() => {
    let active = true
    void window.codey.getConfig().then((config) => { if (active) setAppLanguage(config.language) }).catch(() => undefined)
    const stop = startParallelAgentsRefresh({
      read: (revision) => window.codey.getParallelAgentsData(revision),
      onData: setData, onError: setFailed,
      isComplete: isParallelAgentsWindowComplete,
      isVisible: () => !document.hidden,
      onVisibilityChange: (listener) => {
        document.addEventListener('visibilitychange', listener)
        return () => document.removeEventListener('visibilitychange', listener)
      },
    })
    return () => { active = false; stop() }
  }, [])
  useEffect(() => {
    if (data && selected >= data.agents.length) setSelected(Math.max(0, data.agents.length - 1))
  }, [data, selected])
  useEffect(() => { document.title = `Codey · ${t('parallelAgentsTitle')}` }, [t])
  const agent = data?.agents[selected]
  const completed = data?.agents.filter((item) => item.state === 'completed').length ?? 0
  const activeWorkspaces = data?.agents.filter((item) => item.workspaceStatus === 'active').length ?? 0
  return <main className="parallel-agents-window">
    <header className="parallel-agents-header">
      <h1>{t('parallelAgentsTitle')}</h1>
      <p>{data ? <>{t('parallelAgentsProgress', { completed, total: data.agents.length })} · {data.finished && activeWorkspaces === 0 ? t('parallelAgentsFinished') : t('parallelAgentsRefreshing', { seconds: PARALLEL_AGENTS_REFRESH_MS / 1000 })}{data.agentProfileName && <span className="parallel-agents-workspace-mode">{t('parallelAgentsProfile', { name: data.agentProfileName })}</span>}{data.workspaceMode === 'isolated' && <span className="parallel-agents-workspace-mode">{t('parallelAgentsWorkspaceIsolated')}{activeWorkspaces > 0 ? ` · ${t('parallelAgentsWorkspaceActive', { count: activeWorkspaces })}` : ''}</span>}</> : t('parallelAgentsLoading')}</p>
    </header>
    {failed && <p role="alert">{t('parallelAgentsRefreshError')}</p>}
    {data && agent && <>
      <section className="parallel-agents-graph" aria-label={t('parallelAgentsTitle')}>
        <div className="parallel-agents-parent">{t('parallelAgentsParent')}</div>
        <ol className="parallel-agents-branches">
          {data.agents.map((item, index) => <li key={item.index}>
            <button type="button" className={'parallel-agent-node parallel-agent-state-' + item.state}
              aria-pressed={selected === index} aria-controls="parallel-agent-detail" onClick={() => setSelected(index)}>
              <span className="parallel-agent-node-meta"><strong>{t('parallelAgentsAgent', { number: item.index + 1 })}</strong>
                <span className="parallel-agent-status">{t('parallelAgentState_' + item.state)}</span>
                {item.workspaceStatus && <span className="parallel-agent-workspace-status">{t(workspaceStatusKey(item.workspaceStatus))}</span>}</span>
              <span className="parallel-agent-task">{item.task}</span>
            </button>
          </li>)}
        </ol>
      </section>
      <section id="parallel-agent-detail" className="parallel-agent-detail" aria-labelledby="parallel-agent-heading">
        <h2 id="parallel-agent-heading">{t('parallelAgentsAgent', { number: agent.index + 1 })}<span className={'parallel-agent-status parallel-agent-state-' + agent.state}>{t('parallelAgentState_' + agent.state)}</span></h2>
        <p className="parallel-agent-full-task">{agent.task}</p>
        {agent.agentId && <p className="parallel-agent-id">{agent.agentId}</p>}
        {data.workspaceMode === 'isolated' && agent.workspaceId && <section className="parallel-agent-workspace" aria-label={t('parallelAgentsWorkspace')}>
          <div className="parallel-agent-workspace-heading"><strong>{t('parallelAgentsWorkspace')}</strong><span className={'parallel-agent-workspace-status parallel-agent-workspace-status-' + agent.workspaceStatus}>{t(workspaceStatusKey(agent.workspaceStatus ?? 'active'))}</span></div>
          {agent.changedFiles?.length ? <ul className="parallel-agent-changed-files">{agent.changedFiles.map(file => <li key={file}><code>{file}</code></li>)}</ul> : <p className="parallel-agent-empty">{t('parallelAgentsWorkspaceNoChanges')}</p>}
          {agent.workspaceDiff && <details className="parallel-agent-workspace-diff"><summary>{t('parallelAgentsWorkspaceDiff')}</summary><pre>{agent.workspaceDiff}</pre></details>}
        </section>}
        {agent.error && <p className="parallel-agent-error">{agent.error}</p>}
        {agent.acceptanceRetrying && <p className="parallel-agent-acceptance-retrying">{t('parallelAgentsAcceptanceRetrying')}</p>}
        {agent.acceptanceReview && <div className="parallel-agent-acceptance">
          <strong>{t('parallelAcceptance_' + agent.acceptanceReview.decision)}</strong>
          <p>{agent.acceptanceReview.rationale}</p>
          {agent.acceptanceReview.feedback && <p>{agent.acceptanceReview.feedback}</p>}
        </div>}
        {agent.report ? <pre className="parallel-agent-report">{agent.report}</pre> : <p className="parallel-agent-empty">{t(agent.state === 'pending' || agent.state === 'running' ? 'parallelAgentsAwaitingReport' : 'parallelAgentsNoReport')}</p>}
        {agent.truncated && <p className="parallel-agent-preview-hint">{t('parallelAgentsTruncated')}</p>}
      </section>
    </>}
  </main>
}