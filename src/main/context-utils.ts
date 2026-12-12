import { performance } from 'node:perf_hooks'
import { currentContextDiagnostics } from './context-diagnostics'
import { getEncoding } from 'js-tiktoken'
import { estimatedImageTokens } from '../shared/image-attachments'
import { estimatedMediaAttachmentTokens } from '../shared/media-attachments'
import type { ContextMessage } from './context'

const encoder = getEncoding('o200k_base')

type MessageTokenCacheEntry = {
  role: ContextMessage['role']
  content: ContextMessage['content']
  toolCallId: ContextMessage['tool_call_id']
  extras: string
  tokens: number
}

// Bound retained text as well as entry count in long-running context workers.
const maxCachedMessages = 16_000
const maxCachedCharacters = 16 * 1024 * 1024
const messageTokenCache = new Map<string, MessageTokenCacheEntry>()
const anonymousMessageTokenCache = new WeakMap<object, MessageTokenCacheEntry>()
let cachedCharacters = 0
const cacheSize = (entry: MessageTokenCacheEntry): number => (entry.content?.length ?? 0) + entry.extras.length

function isContextMessage(value: unknown): value is { role: string; content: unknown; images?: unknown; attachments?: unknown; tool_calls?: unknown; tool_call_id?: unknown } {
  return Boolean(value && typeof value === 'object' && 'role' in value && 'content' in value)
}

function modelFacingValue(value: unknown): unknown {
  if (isContextMessage(value)) {
    return {
      role: value.role,
      content: value.content,
      images: value.images,
      attachments: value.attachments,
      tool_calls: value.tool_calls,
      tool_call_id: value.tool_call_id,
    }
  }
  if (Array.isArray(value) && value.every(isContextMessage)) return value.map(modelFacingValue)
  return value
}
export function countContextTokens(value: unknown): number {
  const diagnostics = currentContextDiagnostics()
  const startedAt = diagnostics ? performance.now() : 0
  let imageCount = 0
  let mediaCount = 0
  const serialized = JSON.stringify(modelFacingValue(value), (_key, item: unknown) => {
    if (
      item && typeof item === 'object' &&
      'dataUrl' in item && 'mediaType' in item &&
      typeof item.dataUrl === 'string' && typeof item.mediaType === 'string' &&
      item.dataUrl.startsWith(`data:${item.mediaType};base64,`)
    ) {
      if ('kind' in item) {
        mediaCount += 1
        return { ...item, dataUrl: '[media data omitted]' }
      }
      imageCount += 1
      return { ...item, dataUrl: '[image data omitted]' }
    }
    return item
  })
  try {
    return encoder.encode(serialized).length + imageCount * estimatedImageTokens + mediaCount * estimatedMediaAttachmentTokens
  } finally {
    if (diagnostics) {
      diagnostics.tokenizationCalls += 1
      diagnostics.tokenizationMs += performance.now() - startedAt
      diagnostics.tokenizedCharacters += serialized.length
    }
  }
}

/** Count one message and reuse the result while its model-facing fields stay unchanged. */
export function countContextMessageTokens(message: ContextMessage): number {
  const diagnostics = currentContextDiagnostics()
  // Value comparison survives structured cloning and detects in-place changes to
  // attachments/tool calls. Context bookkeeping never affects model-facing tokens.
  const extras = JSON.stringify([message.images, message.attachments, message.tool_calls])
  const cached = message.id ? messageTokenCache.get(message.id) : anonymousMessageTokenCache.get(message)
  if (cached && cached.role === message.role && cached.content === message.content
    && cached.toolCallId === message.tool_call_id && cached.extras === extras) {
    if (diagnostics) diagnostics.messageCacheHits += 1
    return cached.tokens
  }
  if (diagnostics) diagnostics.messageCacheMisses += 1
  const tokens = countContextTokens(message)
  const entry: MessageTokenCacheEntry = { role: message.role, content: message.content, toolCallId: message.tool_call_id, extras, tokens }
  if (message.id) {
    if (cached) cachedCharacters -= cacheSize(cached)
    messageTokenCache.delete(message.id)
    messageTokenCache.set(message.id, entry)
    cachedCharacters += cacheSize(entry)
    while (messageTokenCache.size > maxCachedMessages || cachedCharacters > maxCachedCharacters) {
      const oldest = messageTokenCache.keys().next().value!
      cachedCharacters -= cacheSize(messageTokenCache.get(oldest)!)
      messageTokenCache.delete(oldest)
    }
  } else {
    anonymousMessageTokenCache.set(message, entry)
  }
  return tokens
}

export function sumContextMessageTokens(messages: readonly ContextMessage[]): number {
  let total = 0
  for (const message of messages) total += countContextMessageTokens(message)
  return total
}

export type ContextTokenCounter = {
  toolDefinitionTokens: number
  layerBaseTokens: number
  requestBaseTokens: number
  message: (message: ContextMessage) => number
  messages: (messages: readonly ContextMessage[]) => number
  layer: (messages: readonly ContextMessage[]) => number
  request: (messages: readonly ContextMessage[]) => number
}

/**
 * Build an additive counter for one context-management pass. Message tokenization
 * is cached; subsequent budget checks only add/subtract cached message totals.
 */
export function createContextTokenCounter(tools: object[]): ContextTokenCounter {
  const toolDefinitionTokens = countContextTokens(tools)
  const layerOverhead = countContextTokens([])
  const requestOverhead = Math.max(0, countContextTokens({ messages: [], tools }) - toolDefinitionTokens)
  const messages = (items: readonly ContextMessage[]) => sumContextMessageTokens(items)
  return {
    toolDefinitionTokens,
    layerBaseTokens: layerOverhead,
    requestBaseTokens: requestOverhead + toolDefinitionTokens,
    message: countContextMessageTokens,
    messages,
    layer: (items) => layerOverhead + messages(items),
    request: (items) => requestOverhead + toolDefinitionTokens + messages(items),
  }
}

/** Remove incomplete tool-call blocks before sending messages to a Chat Completions provider. */
export function normalizeToolCallSequence(messages: ContextMessage[]): ContextMessage[] {
  const result: ContextMessage[] = []
  let changed = false
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'tool') {
      changed = true
      continue
    }
    if (message.role !== 'assistant' || !message.tool_calls?.length) {
      result.push(message)
      continue
    }

    const expected = new Set(message.tool_calls.map((toolCall) => toolCall.id))
    const responses: ContextMessage[] = []
    let next = index + 1
    while (next < messages.length && messages[next].role === 'tool') {
      responses.push(messages[next])
      next += 1
    }
    const received = new Set(responses.map((response) => response.tool_call_id))
    const complete = expected.size > 0
      && received.size === expected.size
      && [...expected].every((id) => received.has(id))
      && responses.every((response) => response.tool_call_id && expected.has(response.tool_call_id))

    if (complete) {
      result.push(message, ...responses)
    } else if (message.content) {
      changed = true
      result.push({ ...message, tool_calls: undefined })
    } else {
      changed = true
    }
    index = next - 1
  }
  return changed ? result : messages
}
