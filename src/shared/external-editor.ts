import type { WindowChoice } from './observation'

export const externalEditorDocumentLimit = 4096
export const externalEditorTextLimit = 32

export function isSafeExternalEditorText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= externalEditorTextLimit &&
    !/[\uD800-\uDFFF]/.test(value) && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
}

export type ExternalEditorProgress = 'waiting' | 'checking'
export type ExternalEditorResult =
  | 'verified' | 'notVerified' | 'uncertain' | 'rejected' | 'changed' | 'timeout' | 'busy' | 'stopped' | 'failed'

export type ExternalEditorBridge = {
  listExternalEditorWindows(projectId: string, conversationId: string): Promise<WindowChoice[]>
  startExternalEditorInsert(projectId: string, conversationId: string, choiceId: string, text: string): Promise<ExternalEditorResult>
  stopExternalEditorInsert(id: string): Promise<void>
  onExternalEditorProgress(listener: (id: string, state: ExternalEditorProgress) => void): () => void
}
