import { describe, expect, it } from 'vitest'
import { turnOutcome } from '../../shared/conversation-turn'
import type { ConversationTurnRecord } from '../../shared/types'
import i18n from './i18n'
import { formatTurnStatus, observationDetails } from './turn-status'

const zh = i18n.getFixedT('zh-CN')
const normal: ConversationTurnRecord = {
  startedAt: 1_000, endedAt: 121_000, result: 'normal', tokenUsage: { totalTokens: 28_000_000, partial: false },
}

describe('completed turn status', () => {
  it('shows a localized observation pause without masking real errors or user cancellation', () => {
    const paused = { ...normal, ...turnOutcome(false, undefined, true), tokenUsage: { totalTokens: 0, partial: false },
      observation: { captureMs: 1100, modelMs: 0 } }
    const status = formatTurnStatus(paused, zh)
    expect(status.summary).toBe('Token 用量 0（未调用模型） · 用时 2 分钟 · 观察已暂停')
    expect(status.errorDetails).toBeUndefined()
    expect(observationDetails(paused, zh)).toContain('窗口采集：1100 毫秒')
    expect(formatTurnStatus(paused, i18n.getFixedT('en')).result).toBe('Observation paused')
    expect(turnOutcome(true, undefined, true).result).toBe('stopped')
    expect(turnOutcome(false, 'timeout', true).result).toBe('timeout')
    expect(observationDetails(normal, zh)).toBeUndefined()
  })
  it('displays compact totals and omits zero units in both languages', () => {
    const status = formatTurnStatus(normal, zh)
    expect(status.summary).toBe('Token 用量 28M · 用时 2 分钟 · 正常结束')
    expect(status.exactUsage).toBe(`Token 用量 ${(28_000_000).toLocaleString()}`)
    expect(formatTurnStatus(normal, i18n.getFixedT('en')).summary).toBe('Token usage 28M · Time taken 2 min · Completed normally')
  })
  it('shows completed sub-second turns without rounding them down to zero', () => {
    const turn = { ...normal, startedAt: 10_000, endedAt: 10_700 }
    expect(formatTurnStatus(turn, zh).summary).toBe('Token 用量 28M · 用时 不足 1 秒 · 正常结束')
    expect(formatTurnStatus(turn, i18n.getFixedT('en')).summary).toBe('Token usage 28M · Time taken under 1 sec · Completed normally')
  })
  it('prioritizes user stop over a simultaneous timeout', () => {
    const stopped = { ...normal, ...turnOutcome(true, 'timeout'), endedAt: 73_999, tokenUsage: { totalTokens: 18_000_000, partial: false } }
    const status = formatTurnStatus(stopped, zh)
    expect(status.summary).toBe('Token 用量 18M · 用时 1 分 12 秒 · 用户停止')
    expect(status.errorDetails).toBeUndefined()
  })
  it.each(['Model request timed out', 'Timeout', '请求超时'])('retains details of %s', (error) => {
    const status = formatTurnStatus({ ...normal, ...turnOutcome(false, error) }, zh)
    expect(status.summary).toBe('Token 用量 28M · 用时 2 分钟 · 超时未响应')
    expect(status.errorDetails).toBe(error)
  })
  it('keeps long errors intact outside the summary and marks legacy usage as unknown', () => {
    const error = 'x'.repeat(120) + '\ntrace'
    const status = formatTurnStatus({ startedAt: 0, endedAt: 48_000, ...turnOutcome(false, error) }, zh)
    expect(status.summary).toBe(`Token 用量未知 · 用时 48 秒 · 异常：${'x'.repeat(60)}…`)
    expect(status.errorDetails).toBe(error)
  })
  it('shows partial totals as lower bounds and does not hide reported zeros', () => {
    expect(formatTurnStatus({ ...normal, endedAt: 3_663_000, tokenUsage: { totalTokens: 1239, partial: true } }, zh).summary)
      .toBe('Token 用量至少 1.23K · 用时 1 小时 1 分 2 秒 · 正常结束')
    expect(formatTurnStatus({ ...normal, endedAt: 1_100, tokenUsage: { totalTokens: 0, partial: false } }, zh).summary)
      .toBe('Token 用量 0 · 用时 不足 1 秒 · 正常结束')
  })
})
