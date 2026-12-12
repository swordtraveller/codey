import { randomUUID } from 'node:crypto'
import type { ContextDebugSnapshot, ContextLayerItem, ContextSource } from '../shared/types'
import { contextImportanceScore, countContextTokens, countContextMessageTokens, type ContextMessage, type ContextResult } from './context'

function sourceOf(message: ContextMessage): ContextSource {
  return message.contextSource ?? 'live'
}

function toItem(message: ContextMessage, source: ContextLayerItem['source']): ContextLayerItem {
  const id = message.id ?? randomUUID()
  const representation = message.representation ?? 'original'
  const pinnedToHot = message.role === 'system' || message.pinnedToHot === true
  return {
    id,
    role: message.role,
    tokenCount: countContextMessageTokens(message),
    createdAt: message.createdAt ?? new Date(0).toISOString(),
    preview: (message.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 240),
    pinnedToHot,
    representation,
    truthRefs: message.truthRefs?.length ? message.truthRefs : [id],
    region: message.contextRegion ?? (message.role === 'system' ? 'permanent' : 'newborn'),
    source,
    pendingDemotion: false,
    enteredHotAt: message.enteredHotAt ?? message.createdAt ?? new Date(0).toISOString(),
    lastAccessedAt: message.lastAccessedAt,
    reuseCount: message.reuseCount ?? 0,
    importanceScore: contextImportanceScore(message),
  }
}

export function buildContextDebugSnapshot(result: ContextResult, config: import('../shared/types').ContextManagementConfig, requestId: string = randomUUID(), roundId: string = requestId, roundCount = 0): ContextDebugSnapshot {
  const system = result.messages.filter((message) => message.role === 'system')
  const hot = result.messages.filter((message) => message.role !== 'system')
  const hotItems = [...system.map((message) => toItem(message, 'system')), ...hot.map((message) => toItem(message, sourceOf(message)))]
  const warmItems = result.warmMessages.map((message) => toItem(message, sourceOf(message) === 'cold-summary-recall' ? 'cold-summary-recall' : 'hot-demotion'))
  const pinnedHotTokens = hotItems.filter((item) => item.pinnedToHot).reduce((sum, item) => sum + item.tokenCount, 0)
  return {
    requestId,
    roundId,
    roundCount,
    createdAt: new Date().toISOString(),
    modelMaxContext: result.metrics.modelMaxContext,
    maxInputTokens: result.metrics.maxInputTokens,
    systemTokens: countContextTokens(system),
    toolDefinitionTokens: result.toolDefinitionTokens,
    hotTokens: result.metrics.compressedTokens,
    hotTokenBudget: config.hotTokenBudget,
    hotHighWatermark: Math.floor(config.hotTokenBudget * 0.9),
    hotLowWatermark: Math.floor(config.hotTokenBudget * 0.8),
    warmTokens: countContextTokens(result.warmMessages),
    warmTokenBudget: config.warmTokenBudget,
    pinnedHotTokens,
    requestTokens: result.metrics.compressedTokens,
    config,
    hot: hotItems,
    warm: warmItems,
  }
}

