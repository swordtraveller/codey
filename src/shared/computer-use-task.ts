import type { ImageAttachment } from './image-attachments'
import type { WindowChoice } from './observation'

export type ComputerUseFixture = 'normal' | 'fault'
export type ComputerUseRejectionCode =
  | 'fileExists' | 'invalidDirectory' | 'folderMissing' | 'invalidFixture'
  | 'unavailable' | 'busy' | 'stopUnavailable' | 'taskExpired' | 'pageNotOpen' | 'windowExpired' | 'stopped' | 'system'

// Expected refusals cross IPC as data; unexpected failures are reported as system results.
export type ComputerUseRejection = { ok: false; code: ComputerUseRejectionCode; relativePath?: string }
export type ComputerUseResult<T> = { ok: true; value: T } | ComputerUseRejection
export type ComputerUseEventKind = 'file' | 'desktop' | 'verify'
export type ComputerUseEventStatus = 'pending' | 'success' | 'rejected' | 'failed'

export type ComputerUseTaskEvent = {
  id: string
  kind: ComputerUseEventKind
  status: ComputerUseEventStatus
  message: string
  at: number
}

export type ComputerUseTask = {
  id: string
  folderId: string
  relativePath: string
  fixture: ComputerUseFixture
  created: boolean
  opened: boolean
  events: ComputerUseTaskEvent[]
}

export type ComputerUseEvidence = {
  taskId: string
  target: WindowChoice
  before: ImageAttachment
  after?: ImageAttachment
  expectedStatus: '验收通过'
  expectedCount: 1
  actualStatus?: string
  actualCount?: number
  success: boolean
  interruption?: 'stopped' | 'system'
  reason?: string
  events: ComputerUseTaskEvent[]
}

export type ComputerUseBridge = {
  listComputerUseWindows(projectId: string, conversationId: string): Promise<ComputerUseResult<WindowChoice[]>>
  createComputerUseFixture(
    projectId: string,
    conversationId: string,
    folderId: string,
    relativeDirectory: string,
    fixture: ComputerUseFixture,
  ): Promise<ComputerUseResult<ComputerUseTask>>
  openComputerUseFixture(projectId: string, conversationId: string, taskId: string): Promise<ComputerUseResult<ComputerUseTask>>
  runComputerUseTask(projectId: string, conversationId: string, taskId: string, choiceId: string): Promise<ComputerUseResult<ComputerUseEvidence>>
  stopComputerUseTask(taskId: string): Promise<void>
}

