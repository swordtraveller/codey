import type { ToolCall } from './tools'
import type { ImageAttachment } from '../shared/image-attachments'

export type AgentToolFrame = {
  image: ImageAttachment
  title: string
  controls: string
}

export type AgentToolProvider = {
  tools: object[]
  execute(toolCall: ToolCall, signal?: AbortSignal): Promise<string | undefined>
  prepare?(signal: AbortSignal): Promise<AgentToolFrame | undefined>
  close?(): Promise<void>
  instructions?: string
}

export async function executeAgentToolProviders(
  providers: AgentToolProvider[],
  toolCall: ToolCall,
  signal?: AbortSignal,
): Promise<string | undefined> {
  for (const provider of providers) {
    signal?.throwIfAborted()
    const result = await provider.execute(toolCall, signal)
    if (result !== undefined) return result
  }
  return undefined
}
