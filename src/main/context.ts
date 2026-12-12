import { createContextStageTimer } from './context-diagnostics'
import type { ImageAttachment } from '../shared/image-attachments'
import type { MediaAttachment } from '../shared/media-attachments'
import type { ContextAction, ContextManagementConfig, ContextMetrics, ContextRepresentation, ContextSummaryArtifact, ModelConfig } from '../shared/types'
import { resolveMaxInputTokens } from '../shared/types'
import type { ToolCall } from './tools'
import { countContextMessageTokens, countContextTokens, createContextTokenCounter, normalizeToolCallSequence } from './context-utils'
import { applyCustomRhaiStrategy } from './rhai-strategy'
export { countContextMessageTokens, countContextTokens, normalizeToolCallSequence } from './context-utils'

export type ContextMessage = {
  id?: string
  createdAt?: string
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  images?: ImageAttachment[]
  attachments?: MediaAttachment[]
  tool_calls?: ToolCall[]
  tool_call_id?: string
  pinnedToHot?: boolean
  representation?: ContextRepresentation
  truthRefs?: string[]
  contextLayer?: 'hot' | 'warm'
  contextRegion?: 'permanent' | 'long-term' | 'newborn'
  contextSource?: 'live' | 'hot-demotion' | 'warm-recall' | 'cold-summary-recall' | 'cold-truth-recall' | 'hot' | 'warm' | 'cold-recall'
  recalledAtRoundId?: string
  lastAccessedAt?: string
  enteredHotAt?: string
  reuseCount?: number
  manualContextLayer?: 'warm'
  /** Legacy persisted values, accepted only for migration. */
  manualProtected?: boolean
  protection?: 'none' | 'partial' | 'full'
}

type TextPart = { text: string; protected: boolean }

export type ContextResult = {
  /** Only Hot is sent to the model. */
  messages: ContextMessage[]
  /** Warm is diagnostic working memory and is never sent directly. */
  warmMessages: ContextMessage[]
  summaryArtifacts: ContextSummaryArtifact[]
  actions: ContextAction[]
  metrics: ContextMetrics
  toolDefinitionTokens: number
  hotTokenBudget?: number
  hotHighWatermark?: number
  hotLowWatermark?: number
  overflow?: {
    reason: 'latest_user_too_large' | 'pinned_hot_overflow' | 'current_round_too_large' | 'hot_overflow'
    requiredReleaseTokens: number
  }
  customStrategyApplied?: boolean
}

export const SUMMARY_LABEL = '[SUMMARY — LOSSY, NOT AUTHORITATIVE]'
const protectedBlockPattern = /```[\s\S]*?```|Traceback \(most recent call\):[\s\S]*?(?=\n\n|$)|(?:^|\n)(?:Error|Exception|Caused by):[^\n]*(?:\n\s+at [^\n]*)*|(?:^|\n)(?:(?:\d{4}-\d{2}-\d{2}[T ][^\n]*)|(?:(?:\[[^\]\n]+\]\s*)?(?:DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b[^\n]*))/g

function isPinned(message: ContextMessage): boolean {
  return message.role === 'system' || message.pinnedToHot === true
}

function isResident(message: ContextMessage): boolean {
  return isPinned(message)
}

function messageRegion(message: ContextMessage): NonNullable<ContextMessage['contextRegion']> {
  // Legacy preference tags must not make whole user messages permanently resident.
  return message.contextRegion === 'long-term' && message.role !== 'system'
    ? 'newborn' : message.contextRegion ?? 'newborn'
}

function isRecalled(message: ContextMessage): boolean {
  return ['warm-recall', 'cold-summary-recall', 'cold-truth-recall', 'cold-recall'].includes(message.contextSource ?? '')
}

function timestamp(value?: string): number {
  const parsed = Date.parse(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

function normalizedContent(message: ContextMessage): string {
  return `${message.role}:${message.content ?? ''}`.replace(/\r\n/g, '\n').trim()
}

function replaceableIds(messages: ContextMessage[]): Set<string> {
  const replaceable = new Set<string>()
  const latestByContent = new Map<string, ContextMessage>()
  const originalTruthRefs = new Set(messages.filter((message) => message.representation !== 'summary').flatMap(refsFor))
  for (const message of messages) {
    const key = normalizedContent(message)
    const previous = latestByContent.get(key)
    if (previous?.id) replaceable.add(previous.id)
    latestByContent.set(key, message)
    if (message.representation === 'summary' && refsFor(message).some((ref) => originalTruthRefs.has(ref)) && message.id) {
      replaceable.add(message.id)
    }
  }
  return replaceable
}

export function contextImportanceScore(message: ContextMessage, replaceable = false, now = Date.now()): number {
  const sourceScore = message.role === 'tool' ? 24
    : message.tool_calls?.length ? 22
      : message.role === 'user' ? 18
        : message.representation === 'summary' ? 6 : 12
  const enteredAgeDays = Math.max(0, (now - timestamp(message.enteredHotAt ?? message.createdAt)) / 86_400_000)
  const accessedAgeDays = Math.max(0, (now - timestamp(message.lastAccessedAt)) / 86_400_000)
  const enteredScore = Math.max(0, 20 - Math.floor(enteredAgeDays))
  const accessedScore = message.lastAccessedAt ? Math.max(0, 12 - Math.floor(accessedAgeDays)) : 0
  const reuseScore = Math.min(5, Math.max(0, message.reuseCount ?? 0)) * 3
  return sourceScore + enteredScore + accessedScore + reuseScore - (replaceable ? 20 : 0)
}
function refsFor(message: ContextMessage): string[] {
  return message.truthRefs?.length ? message.truthRefs : message.id ? [message.id] : []
}

function splitText(content: string): TextPart[] {
  const parts: TextPart[] = []
  let index = 0
  for (const match of content.matchAll(protectedBlockPattern)) {
    const start = match.index ?? 0
    if (start > index) parts.push({ text: content.slice(index, start), protected: false })
    parts.push({ text: match[0], protected: true })
    index = start + match[0].length
  }
  if (index < content.length) parts.push({ text: content.slice(index), protected: false })
  return parts
}

function filterNaturalLanguage(text: string): string {
  const seen = new Set<string>()
  return text.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter((paragraph) => {
    if (!paragraph || seen.has(paragraph)) return false
    seen.add(paragraph)
    return true
  }).join('\n\n')
}

function rewriteNaturalLanguage(text: string): string {
  return text
    .replace(/\b(?:please|kindly|basically|actually|just)\b[:,]?\s*/gi, '')
    .replace(/(?:请注意|需要注意的是|简单来说|也就是)[，,:：]?/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function transformMessage(message: ContextMessage, transform: (text: string) => string): ContextMessage {
  if (!message.content || message.role === 'system' || message.role === 'tool' || message.tool_calls || isResident(message) || message.representation === 'summary') return message
  const content = splitText(message.content).map((part) => part.protected ? part.text : transform(part.text)).filter(Boolean).join('\n\n')
  return content === message.content ? message : { ...message, content }
}

function splitRounds(messages: ContextMessage[]): ContextMessage[][] {
  const rounds: ContextMessage[][] = []
  for (const message of messages) {
    if (message.role === 'user' || rounds.length === 0) rounds.push([message])
    else rounds.at(-1)?.push(message)
  }
  return rounds
}

function splitClosedUnits(messages: ContextMessage[]): { units: ContextMessage[][]; hasOpenTail: boolean } {
  const units: ContextMessage[][] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const expected = new Set(message.tool_calls.map((toolCall) => toolCall.id))
      const unit = [message]
      let next = index + 1
      while (next < messages.length && messages[next].role === 'tool') {
        unit.push(messages[next])
        next += 1
      }
      const received = new Set(unit.slice(1).map((item) => item.tool_call_id))
      const complete = unit.length - 1 === expected.size
        && expected.size === received.size
        && [...expected].every((id) => received.has(id))
      if (!complete) return { units, hasOpenTail: true }
      units.push(unit)
      index = next - 1
    } else if (message.role === 'tool') {
      return { units, hasOpenTail: true }
    } else {
      units.push([message])
    }
  }
  return { units, hasOpenTail: false }
}

function getRecentStart(messages: ContextMessage[], rounds: number): number {
  let userMessages = 0
  for (let index = messages.length - 1; index > 0; index -= 1) {
    if (messages[index].role === 'user') {
      userMessages += 1
      if (userMessages === rounds) return index
    }
  }
  return 1
}

function labelSummary(content: string, refs: string[]): string {
  if (content.startsWith(SUMMARY_LABEL)) return content
  return [
    SUMMARY_LABEL,
    'This content is compressed and may omit details. It is not an authoritative source.',
    'Use context_read with a truth reference before relying on exact wording, code, logs, dates, numbers, versions, or tool data.',
    `Truth references: ${refs.join(', ') || 'unavailable'}`,
    '',
    content,
  ].join('\n')
}

function summaryMessage(original: ContextMessage, content: string): ContextMessage {
  const truthRefs = refsFor(original)
  return {
    ...original,
    content: labelSummary(content, truthRefs),
    representation: 'summary',
    truthRefs,
    contextLayer: 'warm',
    contextSource: original.contextSource === 'cold-summary-recall' ? 'cold-summary-recall' : 'hot-demotion',
  }
}

function stableSummaryId(ids: string[], content: string): string {
  let hash = 2166136261
  for (const character of `${ids.join('|')}|${content}`) {
    hash ^= character.charCodeAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return `summary-${(hash >>> 0).toString(16)}`
}

function buildSummaryArtifact(message: ContextMessage, content: string, method: string): ContextSummaryArtifact {
  const sourceMessageIds = refsFor(message)
  const body = labelSummary(content, sourceMessageIds)
  const createdAt = new Date().toISOString()
  return {
    id: stableSummaryId(sourceMessageIds, body),
    role: message.role === 'system' ? 'assistant' : message.role,
    content: body,
    sourceMessageIds,
    sourcePointers: sourceMessageIds.map((id) => `messages.jsonl#id=${id}`),
    timeRange: { from: message.createdAt ?? createdAt, to: message.createdAt ?? createdAt },
    compressionMethod: method,
    originalTokens: countContextMessageTokens(message),
    compressedTokens: countContextTokens(body),
    generation: 1,
    createdAt,
  }
}

function metrics(originalTokens: number, compressedTokens: number, modelConfig: ModelConfig, contextConfig: ContextManagementConfig, state: Pick<ContextMetrics, 'layered' | 'recalled' | 'filtered' | 'rewritten' | 'truncated'>): ContextMetrics {
  return {
    originalTokens,
    compressedTokens,
    modelMaxContext: modelConfig.modelMaxContext,
    maxInputTokens: resolveMaxInputTokens(contextConfig, modelConfig.modelMaxContext, modelConfig.modelMaxOutputTokens),
    compressionRatio: compressedTokens ? originalTokens / compressedTokens : 1,
    ...state,
  }
}

function manageSingleLayer(messages: ContextMessage[], tools: object[], modelConfig: ModelConfig, contextConfig: ContextManagementConfig): ContextResult {
  const stage = createContextStageTimer()
  const maxInputTokens = resolveMaxInputTokens(contextConfig, modelConfig.modelMaxContext, modelConfig.modelMaxOutputTokens)
  const counter = createContextTokenCounter(tools)
  const originalTokens = counter.request(messages)
  stage('initial-count')
  let managed = messages
  let filtered = false
  let rewritten = false
  let truncated = false
  if (originalTokens >= maxInputTokens) {
    const recentStart = getRecentStart(messages, contextConfig.recentKeepRounds)
    const system = messages.slice(0, 1)
    let older = messages.slice(1, recentStart)
    const recent = messages.slice(recentStart)
    const systemTokens = counter.messages(system)
    const recentTokens = counter.messages(recent)
    let olderTokens = counter.messages(older)
    let managedMessageTokens = systemTokens + olderTokens + recentTokens
    const managedTokens = () => counter.requestBaseTokens + managedMessageTokens

    if (contextConfig.filterEnabled) {
      const before = olderTokens
      older = older.map((message) => transformMessage(message, filterNaturalLanguage))
      managed = [...system, ...older, ...recent]
      olderTokens = counter.messages(older)
      managedMessageTokens = systemTokens + olderTokens + recentTokens
      filtered = olderTokens < before
    }
    if (managedTokens() >= maxInputTokens && contextConfig.rewriteEnabled) {
      const before = olderTokens
      older = older.map((message) => transformMessage(message, rewriteNaturalLanguage))
      managed = [...system, ...older, ...recent]
      olderTokens = counter.messages(older)
      managedMessageTokens = systemTokens + olderTokens + recentTokens
      rewritten = olderTokens < before
    }
    if (contextConfig.truncateEnabled) {
      const rounds = splitRounds(older)
      while (managedTokens() >= maxInputTokens && rounds.length > 0) {
        const removed = rounds.shift() ?? []
        olderTokens -= counter.messages(removed)
        managedMessageTokens = systemTokens + olderTokens + recentTokens
        managed = [...system, ...rounds.flat(), ...recent]
        truncated = true
      }
    }
    // Single-user-turn agent sessions never accumulate five user rounds, so the
    // round boundary above leaves "older" empty and the budget unenforced. Fall
    // back to closed tool-call units (the same units the layered path demotes):
    // keep the most recent units intact and compress/drop the rest.
    if (managedTokens() >= maxInputTokens) {
      const fallback = compressAgentUnits(
        { system, older, recent },
        messages.slice(1),
        maxInputTokens,
        contextConfig,
        counter,
      )
      if (fallback) {
        managed = fallback.messages
        filtered = filtered || fallback.filtered
        rewritten = rewritten || fallback.rewritten
        truncated = truncated || fallback.truncated
      }
    }
  }
  stage('single-compression')
  const sendable = normalizeToolCallSequence(managed)
  const compressedTokens = counter.request(sendable)
  stage('final-count')
  return {
    messages: sendable,
    warmMessages: [],
    summaryArtifacts: [],
    actions: [],
    metrics: metrics(originalTokens, compressedTokens, modelConfig, contextConfig, { layered: false, recalled: false, filtered, rewritten, truncated }),
    toolDefinitionTokens: counter.toolDefinitionTokens,
  }
}

/**
 * Single-layer fallback for agent-shaped sessions: one user turn followed by a
 * long tool-call chain. Keeps the most recent closed units (at least one)
 * verbatim, filters and rewrites the older units, then drops whole units from
 * the oldest end until the request fits the budget. Returns undefined when the
 * unit split is unusable (open tail) or nothing improved.
 */
function compressAgentUnits(
  parts: { system: ContextMessage[]; older: ContextMessage[]; recent: ContextMessage[] },
  nonSystem: ContextMessage[],
  maxInputTokens: number,
  contextConfig: ContextManagementConfig,
  counter: ReturnType<typeof createContextTokenCounter>,
): { messages: ContextMessage[]; filtered: boolean; rewritten: boolean; truncated: boolean } | undefined {
  const { units, hasOpenTail } = splitClosedUnits(nonSystem)
  if (hasOpenTail || units.length < 2) return undefined

  const keepUnits = Math.min(units.length - 1, Math.max(1, contextConfig.recentKeepRounds))
  const protectedMessages = units.slice(-keepUnits).flat()
  const protectedTokens = counter.messages(protectedMessages)
  const systemTokens = counter.messages(parts.system)
  const totalTokens = (candidate: ContextMessage[]) => counter.requestBaseTokens + systemTokens + counter.messages(candidate) + protectedTokens

  let candidate = units.slice(0, units.length - keepUnits).flat()
  const beforeTokens = totalTokens(candidate)

  if (contextConfig.filterEnabled) {
    candidate = candidate.map((message) => transformMessage(message, filterNaturalLanguage))
  }
  const afterFilter = totalTokens(candidate)
  if (contextConfig.rewriteEnabled && afterFilter >= maxInputTokens) {
    candidate = candidate.map((message) => transformMessage(message, rewriteNaturalLanguage))
  }
  const afterRewrite = totalTokens(candidate)

  let droppedUnits = 0
  // Only closed tool-call units are droppable; user and plain assistant
  // messages always stay (they carry the task and the agent's reasoning).
  const droppableUnits = units
    .slice(0, units.length - keepUnits)
    .map((unit) => unit.some((message) => message.role === 'assistant' && message.tool_calls?.length) ? unit : undefined)
  while (totalTokens(candidate) >= maxInputTokens && droppedUnits < droppableUnits.length) {
    const unit = droppableUnits[droppedUnits]
    droppedUnits += 1
    if (!unit) continue
    const removedIds = new Set(unit.map((message) => message.id ?? ''))
    candidate = candidate.filter((message) => message.id === undefined || !removedIds.has(message.id))
  }

  const rebuilt = normalizeToolCallSequence([
    ...parts.system,
    ...candidate,
    ...protectedMessages,
  ])
  const originalRequest = counter.request(normalizeToolCallSequence([...parts.system, ...nonSystem]))
  if (droppedUnits === 0 && afterRewrite >= beforeTokens) return undefined
  if (counter.request(rebuilt) >= originalRequest) return undefined
  return {
    messages: rebuilt,
    filtered: contextConfig.filterEnabled && afterFilter < beforeTokens,
    rewritten: contextConfig.rewriteEnabled && afterRewrite < afterFilter,
    truncated: droppedUnits > 0,
  }
}

function manageLayered(messages: ContextMessage[], tools: object[], modelConfig: ModelConfig, contextConfig: ContextManagementConfig, runtime: ContextManagementRuntime): ContextResult {
  const stage = createContextStageTimer()
  const totalTokens = Math.max(1, Math.floor(modelConfig.modelMaxContext))
  const counter = createContextTokenCounter(tools)
  const toolDefinitionTokens = counter.toolDefinitionTokens
  // The user-configured hot budget wins; the physical request cap is the model
  // window itself (tool definitions must still fit or nothing can be sent).
  const hotBudget = Math.max(1, Math.min(contextConfig.hotTokenBudget, totalTokens - toolDefinitionTokens))
  const highWatermark = Math.max(1, Math.floor(hotBudget * 0.9))
  const lowWatermark = Math.max(1, Math.floor(hotBudget * 0.8))
  const messageCount = (items: ContextMessage[]) => counter.messages(items)
  const originalTokens = counter.request(messages)
  stage('initial-count')
  const now = new Date().toISOString()
  const actions: ContextAction[] = []
  const addAction = (type: ContextAction['type'], items: ContextMessage[], tokenDelta?: number): void => {
    const messageIds = [...new Set(items.flatMap((message) => message.id ? [message.id] : []))]
    if (messageIds.length === 0) return
    const truthRefs = [...new Set(items.flatMap(refsFor))]
    const signature = `${type}:${messageIds.join('|')}`
    if (actions.some((action) => `${action.type}:${action.messageIds.join('|')}` === signature)) return
    actions.push({ type, messageIds, truthRefs, ...(tokenDelta === undefined ? {} : { tokenDelta }) })
  }
  // Only the initial system prompt belongs to the Permanent region at the
  // head. Runtime system messages (e.g. budget warnings) are Newborn: they
  // stay in the ordered stream with the other messages instead of being
  // hoisted to the front, preserving their recency position.
  const firstSystemIndex = messages.findIndex((message) => message.role === 'system')
  const system = firstSystemIndex >= 0
    ? [messages[firstSystemIndex]].map((message) => ({
        ...message,
        contextLayer: 'hot' as const,
        contextRegion: 'permanent' as const,
        contextSource: 'live' as const,
        representation: 'original' as const,
        enteredHotAt: message.enteredHotAt ?? message.createdAt ?? now,
      }))
    : []
  const nonSystem = messages.filter((message, index) => index !== firstSystemIndex)
  const explicitWarm = nonSystem.filter((message) => !isResident(message) && (message.contextLayer === 'warm' || message.manualContextLayer === 'warm'))
  const recalled = nonSystem.filter((message) => isRecalled(message) && !explicitWarm.includes(message))
  const eligible = nonSystem.filter((message) => !explicitWarm.includes(message) && !recalled.includes(message))
  let currentStart = runtime.latestUserMessageId
    ? eligible.findIndex((message) => message.id === runtime.latestUserMessageId && message.role === 'user')
    : -1
  if (currentStart < 0) currentStart = eligible.reduce((found, message, index) => message.role === 'user' ? index : found, 0)
  const historical = eligible.slice(0, currentStart)
  const current = eligible.slice(currentStart)
  const warmCandidates: ContextMessage[] = [...explicitWarm]
  const toHot = (message: ContextMessage, fresh = false): ContextMessage => ({
    ...message,
    contextLayer: 'hot',
    contextRegion: messageRegion(message),
    contextSource: message.contextSource ?? 'live',
    representation: message.representation ?? 'original',
    truthRefs: refsFor(message),
    enteredHotAt: fresh ? now : message.enteredHotAt ?? message.createdAt ?? now,
    reuseCount: Math.max(0, message.reuseCount ?? 0),
  })
  const toWarm = (message: ContextMessage): ContextMessage => ({
    ...message,
    contextLayer: 'warm',
    contextRegion: messageRegion(message),
    contextSource: isRecalled(message) ? message.contextSource : 'hot-demotion',
    representation: message.representation ?? 'original',
    truthRefs: refsFor(message),
  })
  stage('partition')
  const historicalHot = historical.map((message) => toHot(message))
  const currentHot = current.map((message) => toHot(message))
  let hot = [...historicalHot, ...currentHot]
  let hotMessageTokens = messageCount(system) + messageCount(hot)
  const hotTokens = () => counter.layerBaseTokens + hotMessageTokens
  const hotRequestTokens = () => counter.requestBaseTokens + hotMessageTokens
  const fitsHardLimit = () => hotTokens() < hotBudget && hotRequestTokens() < totalTokens
  const replacementSet = replaceableIds([...historicalHot, ...recalled, ...currentHot])
  const demote = (items: ContextMessage[]): void => {
    const selected = new Set(items)
    const selectedHot = hot.filter((message) => selected.has(message))
    if (selectedHot.length === 0) return
    hot = hot.filter((message) => !selected.has(message))
    hotMessageTokens -= messageCount(selectedHot)
    warmCandidates.push(...selectedHot.map(toWarm))
    addAction('demote', selectedHot, -messageCount(selectedHot))
  }
  stage('hot-prepare')
  const historicalCandidates = splitRounds(historicalHot)
    .flatMap((round) => {
      const { units, hasOpenTail } = splitClosedUnits(round)
      const hasResident = units.some((unit) => unit.some(isResident))
      const candidates = !hasResident && !hasOpenTail
        ? [round]
        : units.filter((unit) => unit.every((message) => !isResident(message)))
      return candidates.map((unit) => ({
        messages: unit,
        score: Math.max(...unit.map((message) => contextImportanceScore(message, Boolean(message.id && replacementSet.has(message.id))))),
        lastAccessedAt: Math.max(...unit.map((message) => timestamp(message.lastAccessedAt))),
        enteredHotAt: Math.max(...unit.map((message) => timestamp(message.enteredHotAt ?? message.createdAt))),
        tokens: messageCount(unit),
      }))
    })
    .sort((left, right) => left.enteredHotAt - right.enteredHotAt || left.score - right.score || left.lastAccessedAt - right.lastAccessedAt || right.tokens - left.tokens)

  const latestUser = runtime.latestUserMessageId
    ? currentHot.find((message) => message.id === runtime.latestUserMessageId && message.role === 'user')
    : currentHot.find((message) => message.role === 'user')
  const currentTailStart = latestUser ? Math.max(0, currentHot.findIndex((message) => message.id === latestUser.id) + 1) : currentHot.length
  const currentCandidates = splitClosedUnits(currentHot.slice(currentTailStart)).units
    .filter((unit) => unit.every((message) => !isResident(message)))
    .map((unit) => ({
      messages: unit,
      score: Math.max(...unit.map((message) => contextImportanceScore(message, Boolean(message.id && replacementSet.has(message.id))))),
      lastAccessedAt: Math.max(...unit.map((message) => timestamp(message.lastAccessedAt))),
      enteredHotAt: Math.max(...unit.map((message) => timestamp(message.enteredHotAt ?? message.createdAt))),
      tokens: messageCount(unit),
    }))
    .sort((left, right) => left.enteredHotAt - right.enteredHotAt || left.score - right.score || left.lastAccessedAt - right.lastAccessedAt || right.tokens - left.tokens)
  stage('candidate-sort')
  const latestOnlyMessageTokens = messageCount(system) + (latestUser ? counter.message(latestUser) : 0)
  const latestOnlyLayerTokens = counter.layerBaseTokens + latestOnlyMessageTokens
  const latestOnlyRequestTokens = counter.requestBaseTokens + latestOnlyMessageTokens
  let overflow: ContextResult['overflow']
  if (latestUser && (latestOnlyLayerTokens >= hotBudget || latestOnlyRequestTokens >= totalTokens)) {
    overflow = {
      reason: 'latest_user_too_large',
      requiredReleaseTokens: Math.max(1, latestOnlyLayerTokens - hotBudget + 1, latestOnlyRequestTokens - totalTokens + 1),
    }
  }

  let candidateIndex = 0
  let currentCandidateIndex = 0
  const releaseHistoricalHot = (reachLowWatermark: boolean): void => {
    while (!overflow && candidateIndex < historicalCandidates.length && (!fitsHardLimit() || hotTokens() >= highWatermark)) {
      if (reachLowWatermark && hotTokens() <= lowWatermark && fitsHardLimit()) break
      demote(historicalCandidates[candidateIndex].messages)
      candidateIndex += 1
    }
  }
  const releaseCurrentHot = (): void => {
    while (!overflow && !fitsHardLimit() && currentCandidateIndex < currentCandidates.length) {
      demote(currentCandidates[currentCandidateIndex].messages)
      currentCandidateIndex += 1
    }
  }
  releaseHistoricalHot(true)
  if (!overflow && !fitsHardLimit()) releaseCurrentHot()

  for (const message of recalled) {
    addAction('recall', [message], counter.message(message))
    const promoted = toHot(message, true)
    const insertAt = Math.max(0, hot.length - currentHot.filter((item) => hot.includes(item)).length)
    hot.splice(insertAt, 0, promoted)
    hotMessageTokens += counter.message(promoted)
    if (!overflow && hotTokens() <= highWatermark && fitsHardLimit()) {
      addAction('promote', [promoted], counter.message(promoted))
      continue
    }
    hot.splice(hot.indexOf(promoted), 1)
    hotMessageTokens -= counter.message(promoted)
    warmCandidates.push(toWarm(message))
    releaseHistoricalHot(false)
    if (!overflow && !fitsHardLimit()) releaseCurrentHot()
    if (!overflow && hotTokens() <= highWatermark && fitsHardLimit()) {
      const retry = toHot(message, true)
      hot.splice(Math.max(0, hot.length - currentHot.filter((item) => hot.includes(item)).length), 0, retry)
      hotMessageTokens += counter.message(retry)
      if (hotTokens() <= highWatermark && fitsHardLimit()) addAction('promote', [retry], counter.message(retry))
      else {
        hot.splice(hot.indexOf(retry), 1)
        hotMessageTokens -= counter.message(retry)
      }
    }
  }

  if (!overflow && !fitsHardLimit()) releaseHistoricalHot(false)
  if (!overflow && !fitsHardLimit()) releaseCurrentHot()
  if (!overflow && !fitsHardLimit()) {
    const pinnedBlockers = hot.some((message) => message.pinnedToHot === true)
    overflow = {
      reason: pinnedBlockers ? 'pinned_hot_overflow' : current.length > 1 ? 'current_round_too_large' : 'hot_overflow',
      requiredReleaseTokens: Math.max(1, hotTokens() - hotBudget + 1, hotRequestTokens() - totalTokens + 1),
    }
  }

  stage('hot-rebalance')
  const managed = normalizeToolCallSequence([...system, ...hot])
  let filtered = false
  let rewritten = false
  let warmTokens = 0
  const warmMessages: ContextMessage[] = []
  const summaryArtifacts: ContextSummaryArtifact[] = []
  const warmById = new Map<string, ContextMessage>()
  for (const message of warmCandidates) warmById.set(message.id ?? `${message.role}:${message.createdAt ?? ''}:${warmById.size}`, message)
  const orderedWarm = [...warmById.values()].sort((left, right) => messages.findIndex((message) => message.id === left.id) - messages.findIndex((message) => message.id === right.id))
  stage('warm-sort')
  for (let index = orderedWarm.length - 1; index >= 0; index -= 1) {
    const original = orderedWarm[index]
    const prepared = toWarm(original)
    const tokenCount = counter.message(prepared)
    if (warmTokens + tokenCount <= contextConfig.warmTokenBudget) {
      warmMessages.unshift(prepared)
      warmTokens += tokenCount
      continue
    }
    if (original.representation === 'summary') continue
    let transformed = original
    const methods: string[] = []
    if (contextConfig.filterEnabled) {
      const next = transformMessage(transformed, filterNaturalLanguage)
      if (next !== transformed) {
        filtered = true
        methods.push('filter')
      }
      transformed = next
    }
    if (contextConfig.rewriteEnabled) {
      const next = transformMessage(transformed, rewriteNaturalLanguage)
      if (next !== transformed) {
        rewritten = true
        methods.push('rewrite')
      }
      transformed = next
    }
    const fallback = `A ${original.role} message was removed from Warm memory. Read the referenced Cold truth record for its exact content.`
    const artifact = buildSummaryArtifact(original, transformed.content !== original.content ? transformed.content ?? fallback : fallback, methods.join('/') || 'locator')
    if (!summaryArtifacts.some((summary) => summary.id === artifact.id)) summaryArtifacts.unshift(artifact)
    const summary = summaryMessage({ ...original, id: artifact.id, createdAt: artifact.createdAt }, artifact.content)
    if (warmTokens + counter.message(summary) <= contextConfig.warmTokenBudget) {
      warmMessages.unshift(summary)
      warmTokens += counter.message(summary)
    }
    addAction('summarize', [original], artifact.originalTokens - artifact.compressedTokens)
  }

  stage('warm-compression')
  const compressedTokens = counter.request(managed)
  stage('final-count')
  return {
    messages: managed,
    warmMessages,
    summaryArtifacts,
    actions,
    metrics: metrics(originalTokens, compressedTokens, modelConfig, contextConfig, {
      layered: true,
      recalled: recalled.length > 0 || hot.some((message) => isRecalled(message)),
      filtered,
      rewritten,
      truncated: false,
    }),
    toolDefinitionTokens,
    hotTokenBudget: hotBudget,
    hotHighWatermark: highWatermark,
    hotLowWatermark: lowWatermark,
    overflow,
  }
}
export type ContextManagementRuntime = {
  allowCustomStrategy?: boolean
  latestUserMessageId?: string
  roundId?: string
  roundCount?: number
}

export function manageContext(
  messages: ContextMessage[],
  tools: object[],
  modelConfig: ModelConfig,
  contextConfig: ContextManagementConfig,
  runtime: ContextManagementRuntime = {},
): ContextResult {
  const stage = createContextStageTimer()
  const customMessages = applyCustomRhaiStrategy(messages, tools, modelConfig, contextConfig, runtime)
  stage('custom-strategy')
  if (customMessages) {
    const counter = createContextTokenCounter(tools)
    const originalTokens = counter.request(messages)
    stage('initial-count')
    const compressedTokens = counter.request(customMessages)
    stage('custom-count')
    return {
      messages: customMessages.map((message) => ({
        ...message,
        contextLayer: 'hot',
        contextSource: message.contextSource ?? 'live',
        representation: message.representation ?? 'original',
      })),
      warmMessages: [],
      summaryArtifacts: [],
      actions: [],
      metrics: metrics(originalTokens, compressedTokens, modelConfig, contextConfig, {
        layered: contextConfig.layeredEnabled,
        recalled: customMessages.some((message) => ['warm-recall', 'cold-summary-recall', 'cold-truth-recall', 'cold-recall'].includes(message.contextSource ?? '')),
        filtered: false,
        rewritten: false,
        truncated: false,
      }),
      toolDefinitionTokens: counter.toolDefinitionTokens,
      customStrategyApplied: true,
    }
  }
  return contextConfig.layeredEnabled ? manageLayered(messages, tools, modelConfig, contextConfig, runtime) : manageSingleLayer(messages, tools, modelConfig, contextConfig)
}
