import type { ConversationTurnRecord } from '../../shared/types'
import { formatCompactTokens } from '../../shared/usage-calendar'

type Translate = (key: string, options?: Record<string, unknown>) => string

function formatDuration(turn: ConversationTurnRecord, t: Translate): string {
  if (turn.endedAt === undefined) return t('turnDurationUnknown')
  const elapsedMs = Math.max(0, turn.endedAt - turn.startedAt)
  if (elapsedMs > 0 && elapsedMs < 1000) return t('turnUnderOneSecond')
  const elapsed = Math.floor(elapsedMs / 1000)
  const hours = Math.floor(elapsed / 3600)
  const minutes = Math.floor(elapsed / 60) % 60
  const seconds = elapsed % 60
  const parts: string[] = []
  if (hours) parts.push(t('turnHours', { hours }))
  if (minutes) parts.push(t(seconds ? 'turnMinutesShort' : 'turnMinutes', { minutes }))
  if (seconds || !parts.length) parts.push(t('turnSeconds', { seconds }))
  return parts.join(' ')
}

function errorSummary(error: string | undefined, t: Translate): string {
  const firstLine = error?.trim().split(/[\r\n]/, 1)[0]
    .replace(/^All models in the chain failed \(.*\):\s*/, '').trim()
  if (!firstLine) return t('turnUnknownError')
  const characters = Array.from(firstLine)
  return characters.length > 60 ? `${characters.slice(0, 60).join('')}…` : firstLine
}

export function observationDetails(turn: ConversationTurnRecord, t: Translate): string | undefined {
  const metrics = turn.observation
  if (!metrics) return undefined
  return [
    turn.result === 'observationPaused' && t('observationLost'),
    t('observationCaptureTime', { captureMs: metrics.captureMs }),
    metrics.capture && t('observationCaptureDetails', metrics.capture),
    metrics.modelMs !== undefined && t('observationModelTime', { ms: metrics.modelMs }),
    metrics.estimatedTokens && t('observationTokenDetails', metrics.estimatedTokens),
  ].filter(Boolean).join('\n')
}

export function formatTurnStatus(turn: ConversationTurnRecord, t: Translate) {
  const duration = formatDuration(turn, t)
  const { tokenUsage } = turn
  const usageLabel = (tokens: string) => turn.result === 'observationPaused' && tokenUsage?.totalTokens === 0
    ? t('turnTokensNoRequest')
    : t(tokenUsage?.partial ? 'turnTokensPartial' : 'turnTokens', { tokens })
  const usage = tokenUsage
    ? usageLabel(formatCompactTokens(tokenUsage.totalTokens, tokenUsage.partial ? 'down' : 'nearest'))
    : t('turnTokensUnknown')
  const exactUsage = tokenUsage ? usageLabel(tokenUsage.totalTokens.toLocaleString()) : usage
  const result = turn.result === 'other'
    ? t('otherError', { error: errorSummary(turn.error, t) })
    : t(turn.result)
  const errorDetails = (turn.result === 'other' || turn.result === 'timeout') && turn.error?.trim()
    ? turn.error : undefined
  return { duration, result, exactUsage, errorDetails, summary: t('completed', { usage, duration, result }) }
}
