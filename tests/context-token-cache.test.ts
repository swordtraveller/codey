import { describe, expect, it } from 'vitest'
import { countContextMessageTokens, countContextTokens } from '../src/main/context-utils'
import type { ContextMessage } from '../src/main/context'
import { collectContextDiagnostics, type ContextDiagnostics } from '../src/main/context-diagnostics'

function capture(operation: () => void): ContextDiagnostics {
  let result!: ContextDiagnostics
  collectContextDiagnostics(operation, (metrics) => { result = metrics })
  return result
}

describe('model-facing message token cache', () => {
  it('ignores bookkeeping changes after structured cloning', () => {
    const message: ContextMessage = { id: 'cache-metadata', role: 'user', content: 'Same request.' }
    countContextMessageTokens(message)
    const clone = structuredClone(message)
    Object.assign(clone, { reuseCount: 3, contextLayer: 'warm', pinnedToHot: true, lastAccessedAt: new Date().toISOString() })
    const metrics = capture(() => { expect(countContextMessageTokens(clone)).toBe(countContextMessageTokens(message)) })
    expect(metrics.messageCacheHits).toBe(2)
    expect(metrics.messageCacheMisses).toBe(0)
  })

  it('invalidates nested tool argument changes and tool response IDs', () => {
    const message: ContextMessage = { id: 'cache-tools', role: 'assistant', content: '', tool_calls: [
      { id: 'call', type: 'function', function: { name: 'command_run', arguments: '{"command":"build"}' } },
    ] }
    countContextMessageTokens(message)
    message.tool_calls![0].function.arguments = '{"command":"test"}'
    const metrics = capture(() => { expect(countContextMessageTokens(message)).toBe(countContextTokens(message)) })
    expect(metrics.messageCacheMisses).toBe(1)
    const tool: ContextMessage = { id: 'cache-tool-result', role: 'tool', content: 'OK', tool_call_id: 'call' }
    countContextMessageTokens(tool)
    tool.tool_call_id = 'other-call'
    expect(capture(() => { expect(countContextMessageTokens(tool)).toBe(countContextTokens(tool)) }).messageCacheMisses).toBe(1)
  })

  it('invalidates attachment edits after structured cloning', () => {
    const message: ContextMessage = { id: 'cache-image', role: 'user', content: 'Inspect', images: [
      { id: 'image', name: 'image.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
    ] }
    countContextMessageTokens(message)
    const clone = structuredClone(message)
    expect(capture(() => { countContextMessageTokens(clone) }).messageCacheHits).toBe(1)
    clone.images!.push({ ...clone.images![0], id: 'second-image' })
    expect(capture(() => { expect(countContextMessageTokens(clone)).toBe(countContextTokens(clone)) }).messageCacheMisses).toBe(1)
  })

  it('detects in-place edits to anonymous messages', () => {
    const message: ContextMessage = { role: 'user', content: 'Original' }
    countContextMessageTokens(message)
    message.content = 'A much longer replacement that must be recounted.'
    const metrics = capture(() => { expect(countContextMessageTokens(message)).toBe(countContextTokens(message)) })
    expect(metrics.messageCacheMisses).toBe(1)
  })
})
