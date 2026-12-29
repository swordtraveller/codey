import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ConversationTurnRecord } from '../../../shared/types'

type ComputerUseStatusBarProps = {
  turn?: ConversationTurnRecord
  active: boolean
}

function elapsed(startedAt: number, endedAt?: number): string {
  const milliseconds = Math.max(0, (endedAt ?? Date.now()) - startedAt)
  const seconds = Math.floor(milliseconds / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function ComputerUseStatusBar({ turn, active }: ComputerUseStatusBarProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const [now, setNow] = useState(Date.now())
  const running = active || turn?.result === 'processing'

  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])

  if (!turn && !active) return null

  const result = running ? 'running' : turn?.result ?? 'other'
  const label = result === 'running'
    ? t('computerUseStatusRunning')
    : result === 'normal'
      ? t('computerUseStatusCompleted')
      : result === 'stopped'
        ? t('computerUseStatusStopped')
        : result === 'observationPaused'
          ? t('computerUseStatusPaused')
          : t('computerUseStatusFailed')
  const statusClass = result === 'running' ? 'running' : result === 'normal' ? 'completed' : 'failed'

  return (
    <div className={`computer-use-status-bar is-${statusClass}`} role="status" aria-live="polite">
      <span aria-hidden="true" className="computer-use-status-icon" />
      <strong>{t('computerUseStatusTitle')}</strong>
      <span>{label}</span>
      {turn && <span className="computer-use-status-duration">{elapsed(turn.startedAt, running ? now : turn.endedAt)}</span>}
      {running && <span className="computer-use-status-hint">{t('computerUseStatusHint')}</span>}
    </div>
  )
}
