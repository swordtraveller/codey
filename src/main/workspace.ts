import { applyRunSnapshot, interruptedRunMessage, readRunSnapshot, removeRunSnapshot, type RunSnapshot } from './run-checkpoint'
import { turnTokenUsage } from '../shared/conversation-turn'
import { TaskRunJournal } from './task-run-journal'
import { reconcileModelReferences, type ModelReferenceReplacements } from '../shared/model-deletion'
import { getConfigPath, normalizeConfig, readConfig, serializeConfig } from './config'
import { recoverModelReferenceUpdate, writeModelReferenceUpdate } from './model-reference-update'
import { inferConversationDates, recordConversationActivity } from '../shared/activity-metadata'
import { validTimestamp } from '../shared/list-sorting'
import { messageNavigationPreview, type MessageNavigationEntry } from '../shared/message-navigation'
import { conversationReadState, readMessageMetadata, type ReadMessage } from '../shared/conversation-read-state'
import { createHash, randomUUID } from 'node:crypto'
import { app } from 'electron'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  defaultAgentLimitsConfig,
  defaultCommandExecutionConfig,
  type AppConfig,
  type AgentContextMessage,
  type AgentLimitsConfig,
  type AssistantMessageBlock,
  type ChatMessage,
  type CommandExecutionConfig,
  type ContextCompressionNotice,
  type ContextManagementConfig,
  type ConversationTurnRecord,
  type Conversation,
  type ImageAttachment,
  type MediaAttachment,
  type ModelConfigSnapshot,
  type Project,
  type ProjectFolder,
  type ResourceSelectionOverride,
} from '../shared/types'
import { appendMessageRecords, contextRecordPath, isMessageStoreIndex, readMessageRecords, type MessageStoreIndex } from './workspace-message-store'
import { initialConversationWindowStart } from '../shared/conversation-window'
import type { ConversationHistorySummary, ConversationMessagePage } from '../shared/types'
import { isValidAgentLimitsConfig, normalizeAgentLimitsConfig } from './agent-limits'
import { isValidCommandExecutionConfig, normalizeCommandExecutionConfig } from './command-execution-config'
import { log } from './logger'
import { recoverQuarantinedConversations } from './workspace-recovery'
import { isValidContextManagementConfig, normalizeContextManagementConfig } from './context-config'
import { sanitizeResourceSelection } from './skills'
import {
  hydrateImageAttachments,
  imageReferences,
  persistImageAttachments,
  type StoredImageReference,
} from './image-store'
import {
  hydrateMediaAttachments,
  mediaReferences,
  persistMediaAttachments,
  type StoredMediaReference,
} from './media-store'

type PersistedChatMessage = Omit<ChatMessage, 'images' | 'attachments'> & {
  images?: ImageAttachment[] | StoredImageReference[]
  attachments?: MediaAttachment[] | StoredMediaReference[]
}
type PersistedAgentMessage = Omit<AgentContextMessage, 'images' | 'attachments'> & {
  images?: ImageAttachment[] | StoredImageReference[]
  attachments?: MediaAttachment[] | StoredMediaReference[]
}
type StoredConversation = Omit<Conversation, 'messages' | 'agentMessages' | 'modelConfigId' | 'contextConfigOverride' | 'agentLimits' | 'commandExecution' | 'skillSelection' | 'knowledgeBaseSelection'> & {
  messages: PersistedChatMessage[]
  agentMessages?: PersistedAgentMessage[]
  modelConfigId?: string | null
  contextConfigOverride?: Partial<ContextManagementConfig> | null
  agentLimits?: Partial<AgentLimitsConfig> | null
  commandExecution?: Partial<CommandExecutionConfig> | null
  skillSelection?: Partial<ResourceSelectionOverride>
  knowledgeBaseSelection?: Partial<ResourceSelectionOverride>
  unlockedToolsets?: string[]
}
type LegacyStoredProject = Omit<
  Project,
  'defaultModelConfigId' | 'contextConfigOverride' | 'folders' | 'pythonEnvironmentFolderId' | 'conversations' | 'skillSelection' | 'knowledgeBaseSelection'
> & {
  defaultModelConfigId?: string | null
  contextConfigOverride?: Partial<ContextManagementConfig> | null
  folders: Array<ProjectFolder | string>
  pythonEnvironmentFolderId?: string | null
  conversations: StoredConversation[]
  skillSelection?: Partial<ResourceSelectionOverride>
  knowledgeBaseSelection?: Partial<ResourceSelectionOverride>
}
type StoredProjectMetadata = Omit<Project, 'conversations' | 'defaultModelConfigId' | 'contextConfigOverride' | 'folders' | 'pythonEnvironmentFolderId' | 'commandExecutionDefault' | 'agentLimitsDefault' | 'skillSelection' | 'knowledgeBaseSelection'> & {
  defaultModelConfigId?: string | null
  contextConfigOverride?: Partial<ContextManagementConfig> | null
  commandExecutionDefault?: Partial<CommandExecutionConfig> | null
  agentLimitsDefault?: Partial<AgentLimitsConfig> | null
  skillSelection?: Partial<ResourceSelectionOverride>
  knowledgeBaseSelection?: Partial<ResourceSelectionOverride>
  folders: Array<ProjectFolder | string>
  pythonEnvironmentFolderId?: string | null
  conversationIds: string[]
}
type WorkspaceManifest = { version: 2; projectIds: string[] }

type PagedConversation = Omit<StoredConversation, 'messages' | 'agentMessages'> & {
  storageVersion: 3
  messageIndex: MessageStoreIndex
  history: ConversationHistorySummary
}
type HistoryState = { index: MessageStoreIndex; loaded: boolean; loading?: Promise<void> }
let historyStates = new Map<string, HistoryState>()

let projects: Project[] | undefined
let projectsLoad: Promise<Project[]> | undefined
let loadedUserDataPath: string | undefined
let modelUpdateBarrier = Promise.resolve()
let writeQueues = new Map<string, Promise<void>>()

function userDataPath(): string {
  const current = app.getPath('userData')
  if (loadedUserDataPath !== current) {
    loadedUserDataPath = current
    historyStates = new Map()
    projects = undefined
    projectsLoad = undefined
    writeQueues = new Map<string, Promise<void>>()
    modelUpdateBarrier = Promise.resolve()
  }
  return current
}

function getWorkspacePath(): string {
  return join(userDataPath(), 'workspace.json')
}

function storageRoot(): string {
  return join(userDataPath(), 'workspace-data')
}

function key(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url') || 'empty'
}

function projectPath(projectId: string): string {
  return join(storageRoot(), 'projects', key(projectId), 'project.json')
}

function conversationPath(projectId: string, conversationId: string): string {
  return join(storageRoot(), 'projects', key(projectId), 'conversations', `${key(conversationId)}.json`)
}

/** Stored beside the conversation shard; IDs are encoded as data, never interpolated as paths. */
export function taskRunJournalPath(projectId: string, conversationId: string): string {
  return `${conversationPath(projectId, conversationId)}.task-runs.jsonl`
}

export function runCheckpointPath(projectId: string, conversationId: string): string {
  return conversationPath(projectId, conversationId) + '.running'
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, JSON.stringify(value), 'utf8')
    // A forced exit can leave the temporary file behind, but never a truncated live shard.
    await rename(temporaryPath, path)
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined)
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWorkspaceManifest(value: unknown): value is WorkspaceManifest {
  return isRecord(value)
    && value.version === 2
    && Array.isArray(value.projectIds)
    && value.projectIds.every((projectId) => typeof projectId === 'string')
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function quarantineBrokenFile(path: string, error: unknown): Promise<void> {
  const quarantinedPath = `${path}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`
  await rename(path, quarantinedPath).catch((renameError: NodeJS.ErrnoException) => {
    if (!isMissingFile(renameError)) throw renameError
  })
  log.warn('workspace.storage.quarantined', {
    path,
    quarantinedPath,
    error: error instanceof Error ? error.message : String(error),
  })
}

async function discoverProjectIds(): Promise<string[]> {
  const projectsDirectory = join(storageRoot(), 'projects')
  try {
    const entries = await readdir(projectsDirectory, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        directoryName: entry.name,
        projectId: Buffer.from(entry.name, 'base64url').toString('utf8'),
      }))
      .filter(({ directoryName, projectId }) => projectId.length > 0 && key(projectId) === directoryName)
      .map(({ projectId }) => projectId)
      .sort()
  } catch (error) {
    if (isMissingFile(error)) return []
    throw error
  }
}

function serializeWrite<T>(scope: string, operation: () => Promise<T>): Promise<T> {
  userDataPath()
  const previous = writeQueues.get(scope) ?? Promise.resolve()
  const result = Promise.all([previous, modelUpdateBarrier]).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  writeQueues.set(scope, settled)
  void settled.then(() => {
    if (writeQueues.get(scope) === settled) writeQueues.delete(scope)
  })
  return result
}

async function awaitPendingWrites(): Promise<void> {
  await modelUpdateBarrier
  while (writeQueues.size > 0) await Promise.all([...writeQueues.values()])
}

function projectWriteScope(projectId: string): string {
  return `project:${projectId}`
}

function conversationWriteScope(projectId: string, conversationId: string): string {
  return `conversation:${projectId}:${conversationId}`
}

function normalizeOverride(
  value: Partial<ContextManagementConfig> | null | undefined,
): ContextManagementConfig | null {
  return value ? normalizeContextManagementConfig(value) : null
}

function normalizeStoredAgentLimits(
  value: Partial<AgentLimitsConfig> | null | undefined,
): AgentLimitsConfig | null {
  // null = inherit the upper layer (project for conversations, global for
  // projects). Invalid stored configs fall back to inherit rather than a
  // materialized default so a bad write never freezes stale settings.
  if (value === null || value === undefined) return null
  const normalized = normalizeAgentLimitsConfig(value)
  return isValidAgentLimitsConfig(normalized)
    ? normalized
    : null
}

function normalizeStoredCommandExecution(
  value: Partial<CommandExecutionConfig> | null | undefined,
): CommandExecutionConfig | null {
  // null = inherit the upper layer (project for conversations, global for
  // projects). Invalid stored configs fall back to inherit rather than a
  // materialized default so a bad write never freezes stale settings.
  if (value === null || value === undefined) return null
  const normalized = normalizeCommandExecutionConfig(value)
  return isValidCommandExecutionConfig(normalized)
    ? normalized
    : null
}

function validateOverride(contextConfig: ContextManagementConfig | null): ContextManagementConfig | null {
  if (!contextConfig) return null
  const normalized = normalizeContextManagementConfig(contextConfig)
  if (!isValidContextManagementConfig(normalized)) throw new Error('Enter valid context settings')
  return normalized
}

async function normalizeConversation(value: StoredConversation): Promise<Conversation> {
  const messages = await Promise.all(value.messages.map(async (message) => ({
    ...message,
    images: await hydrateImageAttachments(message.images),
    attachments: await hydrateMediaAttachments(message.attachments),
  })))
  const storedAgentMessages = value.agentMessages ?? value.messages.map(({ role, content, images, attachments }) => ({ role, content, images, attachments }))
  const agentMessages = await Promise.all(storedAgentMessages.map(async (message) => ({
    ...message,
    images: await hydrateImageAttachments(message.images),
    attachments: await hydrateMediaAttachments(message.attachments),
  })))
  return {
    ...value,
    ...inferConversationDates(value, messages),
    archived: value.archived === true,
    titleCustomized: value.titleCustomized === true,
    modelConfigId: value.modelConfigId ?? null,
    lastUsedModelId: typeof value.lastUsedModelId === 'string' && value.lastUsedModelId.trim()
      ? value.lastUsedModelId
      : undefined,
    hotLongTermContent: typeof value.hotLongTermContent === 'string' ? value.hotLongTermContent : '',
    contextConfigOverride: normalizeOverride(value.contextConfigOverride),
    agentLimits: normalizeStoredAgentLimits(value.agentLimits),
    commandExecution: normalizeStoredCommandExecution(value.commandExecution),
    skillSelection: sanitizeResourceSelection(value.skillSelection),
    knowledgeBaseSelection: sanitizeResourceSelection(value.knowledgeBaseSelection),
    unlockedToolsets: Array.isArray(value.unlockedToolsets)
      ? [...new Set(value.unlockedToolsets.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== ''))]
      : [],
    messages,
    agentMessages,
  }
}

async function normalizeProjectMetadata(
  value: StoredProjectMetadata,
  conversations: Conversation[],
): Promise<Project> {
  const folders = value.folders.map((folder) =>
    typeof folder === 'string' ? { id: randomUUID(), path: folder } : folder,
  )
  const configuredFolder = folders.some((folder) => folder.id === value.pythonEnvironmentFolderId)
  return {
    id: value.id,
    name: value.name,
    createdAt: value.createdAt === undefined
      ? conversations.map((conversation) => validTimestamp(conversation.createdAt)).filter((date): date is string => Boolean(date)).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
      : validTimestamp(value.createdAt) ?? null,
    archived: value.archived === true,
    defaultModelConfigId: value.defaultModelConfigId ?? null,
    contextConfigOverride: normalizeOverride(value.contextConfigOverride),
    commandExecutionDefault: normalizeStoredCommandExecution(value.commandExecutionDefault),
    agentLimitsDefault: normalizeStoredAgentLimits(value.agentLimitsDefault),
    skillSelection: sanitizeResourceSelection(value.skillSelection),
    knowledgeBaseSelection: sanitizeResourceSelection(value.knowledgeBaseSelection),
    folders,
    conversations,
    pythonEnvironmentFolderId: configuredFolder
      ? (value.pythonEnvironmentFolderId ?? null)
      : (folders[0]?.id ?? null),
  }
}

async function persistAttachmentsForConversation(projectId: string, conversation: Conversation): Promise<void> {
  for (const message of [...conversation.messages, ...conversation.agentMessages]) {
    await persistImageAttachments(projectId, conversation.id, message.images)
    await persistMediaAttachments(projectId, conversation.id, message.attachments)
  }
}

function storedConversation(projectId: string, conversation: Conversation): StoredConversation {
  return {
    ...conversation,
    messages: conversation.messages.map((message) => ({
      ...message,
      images: imageReferences(projectId, conversation.id, message.images),
      attachments: mediaReferences(projectId, conversation.id, message.attachments),
    })),
    agentMessages: conversation.agentMessages.map((message) => ({
      ...message,
      images: imageReferences(projectId, conversation.id, message.images),
      attachments: mediaReferences(projectId, conversation.id, message.attachments),
    })),
  }
}

function storedProjectMetadata(project: Project): StoredProjectMetadata {
  const { conversations, ...metadata } = project
  return { ...metadata, conversationIds: conversations.map((conversation) => conversation.id) }
}

function summarizeConversation(conversation: { messages: ReadMessage[]; lastReadMessageId?: string }): ConversationHistorySummary {
  const messages = conversation.messages
  const last = messages.at(-1)
  return {
    revision: createHash('sha256').update(JSON.stringify(messages.map(({ id, turn }) => [id, turn]))).digest('hex'),
    messageCount: messages.length,
    turnCount: messages.filter((message) => message.role === 'user').length,
    ...conversationReadState(messages, conversation.lastReadMessageId),
    lastMessageId: last?.id,
    lastAssistantMessageId: [...messages].reverse().find((message) => message.role === 'assistant')?.id,
    lastUserMessage: (() => { const user = [...messages].reverse().find((message) => message.role === 'user'); return user ? { id: user.id, turn: user.turn } : undefined })(),
  }
}

async function hydrateConversationHistory(projectId: string, conversation: Conversation): Promise<void> {
  const path = conversationPath(projectId, conversation.id)
  const state = historyStates.get(path)
  if (!state || state.loaded) return
  if (state.loading) return state.loading
  state.loading = (async () => {
    const messages = await readMessageRecords<PersistedChatMessage>(path + '.records', state.index.messages)
    const [agentMessages] = await readMessageRecords<PersistedAgentMessage[]>(contextRecordPath(path + '.records', state.index.context), [state.index.context])
    const hydrated = await normalizeConversation({ ...conversation, messages, agentMessages })
    conversation.messages = hydrated.messages
    conversation.agentMessages = hydrated.agentMessages
    state.loaded = true
  })()
  try { await state.loading } finally { state.loading = undefined }
}

async function recoverInterruptedConversation(projectId: string, conversation: Conversation): Promise<void> {
  const path = conversationPath(projectId, conversation.id)
  const entries = historyStates.get(path)?.index.messages ?? conversation.messages
  if (!entries.some((message) => message.turn?.result === 'processing')) return
  try {
    await hydrateConversationHistory(projectId, conversation)
    const checkpointPath = runCheckpointPath(projectId, conversation.id)
    const snapshot = await readRunSnapshot(checkpointPath)
    const journal = await TaskRunJournal.open(taskRunJournalPath(projectId, conversation.id))
    const interrupted = conversation.messages.filter((message) => message.turn?.result === 'processing')
    for (const message of interrupted) {
      const previous = message.turn!
      const events = previous.runId ? journal.all().filter((event) => event.runId === previous.runId) : []
      const matching = snapshot && snapshot.runId === previous.runId && snapshot.userMessageId === message.id ? snapshot : undefined
      const lastRecordedAt = Math.max(previous.startedAt, matching?.updatedAt ?? 0,
        ...events.map((event) => Date.parse(event.at)).filter(Number.isFinite))
      const turn: ConversationTurnRecord = {
        ...previous, result: 'other', endedAt: lastRecordedAt, error: interruptedRunMessage,
        tokenUsage: previous.runId ? turnTokenUsage(events, previous.runId) : undefined,
      }
      if (matching) applyRunSnapshot(conversation, matching, turn, true)
      else message.turn = turn
    }
    // Publish recovered messages and terminal status together, before retiring the checkpoint.
    await persistConversation(projectId, conversation)
    for (const message of interrupted) {
      const runId = message.turn?.runId
      if (runId && !journal.all().some((event) => event.runId === runId && event.type === 'run-finished')) {
        await journal.append(runId, { type: 'run-finished', status: 'failed', error: interruptedRunMessage })
      }
    }
    await removeRunSnapshot(checkpointPath)
    log.warn('conversation.run.recovered', { projectId, conversationId: conversation.id, count: interrupted.length })
  } catch (error) {
    throw new WorkspaceMigrationError('Interrupted conversation recovery failed; recovery files preserved', { cause: error })
  }
}

export function finishConversationRun(projectId: string, conversationId: string, snapshot: RunSnapshot,
  turn: ConversationTurnRecord, interrupted = false): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    await hydrateConversationHistory(projectId, conversation)
    applyRunSnapshot(conversation, snapshot, turn, interrupted)
    if (turn.endedAt !== undefined) recordConversationActivity(conversation, new Date(turn.endedAt).toISOString())
    await persistConversation(projectId, conversation)
    return project
  })
}

async function persistConversation(projectId: string, conversation: Conversation): Promise<void> {
  const path = conversationPath(projectId, conversation.id)
  const state = historyStates.get(path)
  const { messages, agentMessages, ...metadata } = storedConversation(projectId, conversation)
  const unloaded = state && !state.loaded
  const history = unloaded ? { ...conversation.history! } : summarizeConversation({ messages, lastReadMessageId: metadata.lastReadMessageId })
  const index = unloaded ? state.index
    : await appendMessageRecords(path + '.records', messages, agentMessages ?? [], state?.index)
  // Read state changes must not hydrate message bodies.
  if (unloaded) {
    Object.assign(history, conversationReadState(index.messages, conversation.lastReadMessageId))
  }
  const stored: PagedConversation = { ...metadata, storageVersion: 3, messageIndex: index, history }
  await writeJson(path, stored)
  conversation.history = history
  historyStates.set(path, { index, loaded: state?.loaded ?? true })
  if (state && state.index.context.hash !== index.context.hash) {
    // Full-context writers hydrate first, so no reader still needs the old snapshot.
    await unlink(contextRecordPath(path + '.records', state.index.context)).catch(() => undefined)
  }
}

/** Lightweight IPC projection. Neither chat bodies nor model context cross this boundary. */
export function projectForRenderer(project: Project): Project {
  return {
    ...project,
    conversations: project.conversations.map((conversation) => {
      const state = historyStates.get(conversationPath(project.id, conversation.id))
      const history = state && !state.loaded ? conversation.history! : summarizeConversation(conversation)
      return { ...conversation, messages: [], agentMessages: [], history }
    }),
  }
}

export async function getProjectsForRenderer(): Promise<Project[]> {
  await modelUpdateBarrier
  return (await loadProjects()).map(projectForRenderer)
}

export async function getConversationMessagePage(projectId: string, conversationId: string, before: string | null = null): Promise<ConversationMessagePage> {
  if (before !== null && typeof before !== 'string') throw new Error('Invalid conversation cursor')
  const project = await findProject(projectId)
  const conversation = findConversation(project, conversationId)
  const path = conversationPath(projectId, conversationId)
  const state = historyStates.get(path)
  const history = state && !state.loaded ? conversation.history! : summarizeConversation(conversation)
  const entries = state && !state.loaded ? state.index.messages : conversation.messages
  const end = before === null ? entries.length : entries.findIndex((message) => message.id === before)
  if (end < 0) throw new Error('Conversation cursor no longer exists')
  const start = initialConversationWindowStart(entries.slice(0, end))
  const messages = state && !state.loaded
    ? await Promise.all((await readMessageRecords<PersistedChatMessage>(path + '.records', state.index.messages.slice(start, end))).map(async (message) => ({
      ...message, images: await hydrateImageAttachments(message.images), attachments: await hydrateMediaAttachments(message.attachments),
    })))
    : conversation.messages.slice(start, end)
  return { messages, before: start > 0 ? entries[start].id : null, revision: history.revision }
}

/** Read only user records, without hydrating attachment payloads or loading assistant history. */
export async function getConversationNavigation(projectId: string, conversationId: string): Promise<MessageNavigationEntry[]> {
  const project = await findProject(projectId)
  const conversation = findConversation(project, conversationId)
  const path = conversationPath(projectId, conversationId)
  const state = historyStates.get(path)
  const messages = state && !state.loaded
    ? await readMessageRecords<PersistedChatMessage>(path + '.records', state.index.messages.filter((message) => message.role === 'user'))
    : conversation.messages.filter((message) => message.role === 'user')
  return messages.map((message) => ({
    id: message.id, createdAt: message.createdAt,
    preview: messageNavigationPreview(message.content || message.attachments?.map((attachment) => attachment.name).join(', ') || ''),
  }))
}

async function persistProjectMetadata(project: Project): Promise<void> {
  await writeJson(projectPath(project.id), storedProjectMetadata(project))
}

async function persistManifest(currentProjects: Project[]): Promise<void> {
  const manifest: WorkspaceManifest = { version: 2, projectIds: currentProjects.map((project) => project.id) }
  await writeJson(getWorkspacePath(), manifest)
}

async function migrateLegacyProjects(stored: LegacyStoredProject[]): Promise<Project[]> {
  const migrated: Project[] = []
  for (const value of stored) {
    const conversations = await Promise.all(value.conversations.map(normalizeConversation))
    const project = await normalizeProjectMetadata({
      ...value,
      conversationIds: conversations.map((conversation) => conversation.id),
    }, conversations)
    for (const conversation of project.conversations) {
      await persistAttachmentsForConversation(project.id, conversation)
      await persistConversation(project.id, conversation)
    }
    await persistProjectMetadata(project)
    migrated.push(project)
  }
  await persistManifest(migrated)
  return migrated
}

class WorkspaceMigrationError extends Error {}

type ShardedLoadResult = {
  projects: Project[]
  repaired: boolean
}

async function loadShardedProjects(manifest: WorkspaceManifest): Promise<ShardedLoadResult> {
  const loaded: Project[] = []
  let repaired = false
  for (const projectId of manifest.projectIds) {
    let projectRepaired = false
    const metadataPath = projectPath(projectId)
    let metadata: StoredProjectMetadata
    try {
      const parsed = JSON.parse(await readFile(metadataPath, 'utf8')) as unknown
      if (
        !isRecord(parsed)
        || parsed.id !== projectId
        || typeof parsed.name !== 'string'
        || !Array.isArray(parsed.folders)
        || !Array.isArray(parsed.conversationIds)
      ) throw new Error('Invalid project metadata')
      metadata = parsed as StoredProjectMetadata
    } catch (error) {
      if (!isMissingFile(error)) await quarantineBrokenFile(metadataPath, error)
      log.warn('workspace.project.skipped', { projectId, error: error instanceof Error ? error.message : String(error) })
      projectRepaired = true
      repaired = true
      continue
    }

    try {
      const recoveredIds = await recoverQuarantinedConversations(dirname(conversationPath(projectId, '')), metadata.conversationIds, {
        onSkip: (file, error) => log.warn('workspace.recovery.skipped', { projectId, file, error: error instanceof Error ? error.message : String(error) }),
      })
      if (recoveredIds.length) {
        await writeJson(metadataPath + '.before-history-recovery-' + randomUUID(), metadata)
        metadata.conversationIds.push(...recoveredIds)
        await writeJson(metadataPath, metadata)
        log.warn('workspace.conversations.recovered', { projectId, count: recoveredIds.length })
      }
    } catch (error) { throw new WorkspaceMigrationError('Conversation history recovery failed; original files preserved', { cause: error }) }

    const conversations: Conversation[] = []
    for (const conversationId of metadata.conversationIds) {
      if (typeof conversationId !== 'string') {
        projectRepaired = true
        repaired = true
        continue
      }
      const storedPath = conversationPath(projectId, conversationId)
      try {
        const parsed = JSON.parse(await readFile(storedPath, 'utf8')) as unknown
        if (!isRecord(parsed)) throw new Error('Invalid conversation data')
        if (parsed.storageVersion !== undefined && parsed.storageVersion !== 3) {
          throw new WorkspaceMigrationError(`Unsupported conversation storage version ${String(parsed.storageVersion)}; please use a newer Codey version`)
        }
        if (parsed.storageVersion === 3) {
          const stored = parsed as PagedConversation
          if (!isMessageStoreIndex(stored.messageIndex) || !stored.history) throw new Error('Invalid conversation index')
          if (stored.messageIndex.readStateVersion !== undefined && stored.messageIndex.readStateVersion !== 2) {
            throw new WorkspaceMigrationError(`Unsupported conversation read index version ${String(stored.messageIndex.readStateVersion)}; please use a newer Codey version`)
          }
          if (stored.messageIndex.readStateVersion !== 2) {
            // Upgrade only the small index; preserve the original bodies and model context.
            try {
              const messages = await readMessageRecords<ChatMessage>(storedPath + '.records', stored.messageIndex.messages)
              stored.messageIndex.messages = stored.messageIndex.messages.map((entry, i) => ({ ...entry, ...readMessageMetadata(messages[i]) }))
              stored.messageIndex.readStateVersion = 2
              stored.history = summarizeConversation({ messages, lastReadMessageId: stored.lastReadMessageId })
              await writeJson(storedPath, stored)
            } catch (error) { throw new WorkspaceMigrationError('Conversation read index migration failed', { cause: error }) }
          }
          if (stored.createdAt === undefined || stored.lastActivityAt === undefined) {
            // Existing indexes already contain turn times. Read at most two bodies for older messages without turn metadata.
            try {
              const entries = stored.messageIndex.messages.filter((entry) => entry.role === 'user' || entry.replyContent !== false)
              const boundaries = entries.length > 1 ? [entries[0], entries[entries.length - 1]] : entries
              const messages = await readMessageRecords<ChatMessage>(storedPath + '.records', boundaries)
              Object.assign(stored, inferConversationDates(stored, [...entries, ...messages]))
              await writeJson(storedPath, stored)
            } catch (error) { throw new WorkspaceMigrationError('Conversation activity migration failed; original history preserved', { cause: error }) }
          }
          const { storageVersion: _version, messageIndex: _index, ...metadata } = stored
          const conversation = await normalizeConversation({ ...metadata, messages: [], agentMessages: [] })
          historyStates.set(storedPath, { index: stored.messageIndex, loaded: false })
          await recoverInterruptedConversation(projectId, conversation)
          conversations.push(conversation)
        } else {
          if (!Array.isArray(parsed.messages)) throw new Error('Invalid conversation data')
          const conversation = await normalizeConversation(parsed as StoredConversation)
          // Keep the source recoverable; publish the new index only after records are durable.
          try {
            await writeJson(storedPath + '.legacy', parsed)
            await persistConversation(projectId, conversation)
            await recoverInterruptedConversation(projectId, conversation)
          } catch (error) { throw new WorkspaceMigrationError('Conversation migration failed', { cause: error }) }
          conversations.push(conversation)
        }
      } catch (error) {
        if (error instanceof WorkspaceMigrationError) throw error
        if (!isMissingFile(error)) await quarantineBrokenFile(storedPath, error)
        log.warn('workspace.conversation.skipped', {
          projectId,
          conversationId,
          error: error instanceof Error ? error.message : String(error),
        })
        projectRepaired = true
        repaired = true
      }
    }

    try {
      const project = await normalizeProjectMetadata(metadata, conversations)
      if (project.conversations.length === 0) {
        const replacement = createConversationRecord(1)
        project.conversations.push(replacement)
        await persistConversation(project.id, replacement)
        projectRepaired = true
        repaired = true
      }
      if (project.conversations.length !== metadata.conversationIds.length) {
        projectRepaired = true
        repaired = true
      }
      if (metadata.createdAt === undefined) {
        // Freeze evidence-based legacy dates (including unknown) so later history changes cannot rewrite creation time.
        try { await persistProjectMetadata(project) }
        catch (error) { throw new WorkspaceMigrationError('Project date migration failed; original metadata preserved', { cause: error }) }
      } else if (projectRepaired) await persistProjectMetadata(project)
      loaded.push(project)
    } catch (error) {
      if (error instanceof WorkspaceMigrationError) throw error
      await quarantineBrokenFile(metadataPath, error)
      log.warn('workspace.project.skipped', { projectId, error: error instanceof Error ? error.message : String(error) })
      projectRepaired = true
      repaired = true
    }
  }
  return { projects: loaded, repaired }
}

async function recoverShardedProjects(reason: unknown): Promise<Project[]> {
  const projectIds = await discoverProjectIds()
  const recovered = await loadShardedProjects({ version: 2, projectIds })
  await persistManifest(recovered.projects)
  log.warn('workspace.storage.recovered', {
    projectCount: recovered.projects.length,
    reason: reason instanceof Error ? reason.message : String(reason),
  })
  return recovered.projects
}

async function loadProjects(): Promise<Project[]> {
  userDataPath()
  if (projects) return projects
  if (projectsLoad) return projectsLoad
  projectsLoad = (async () => {
    const workspacePath = getWorkspacePath()
    try {
      const stored = JSON.parse(await readFile(workspacePath, 'utf8')) as unknown
      if (Array.isArray(stored)) {
        try {
          await writeJson(workspacePath + '.legacy', stored)
          projects = await migrateLegacyProjects(stored as LegacyStoredProject[])
        } catch (error) { throw new WorkspaceMigrationError('Workspace migration failed', { cause: error }) }
      } else if (isWorkspaceManifest(stored)) {
        const loaded = await loadShardedProjects(stored)
        projects = loaded.projects
        if (loaded.repaired) await persistManifest(projects)
      } else if (isRecord(stored) && stored.version !== undefined && stored.version !== 2) {
        throw new WorkspaceMigrationError(`Unsupported workspace storage version ${String(stored.version)}; please use a newer Codey version`)
      } else {
        throw new Error('Invalid workspace manifest')
      }
    } catch (error) {
      if (error instanceof WorkspaceMigrationError) throw error
      if (isMissingFile(error)) {
        const projectIds = await discoverProjectIds()
        projects = projectIds.length === 0 ? [] : await recoverShardedProjects(new Error('Workspace manifest was missing'))
      } else {
        await quarantineBrokenFile(workspacePath, error)
        projects = await recoverShardedProjects(error)
      }
    }
    return projects
  })()
  try {
    return await projectsLoad
  } finally {
    projectsLoad = undefined
  }
}

function createConversationRecord(index: number): Conversation {
  const createdAt = new Date().toISOString()
  return {
    id: randomUUID(),
    createdAt,
    lastActivityAt: createdAt,
    title: `Conversation ${index}`,
    titleCustomized: false,
    archived: false,
    modelConfigId: null,
    contextConfigOverride: null,
    // null = inherit the project agent-limits default.
    agentLimits: null,
    // null = inherit the project default (and, through it, the global review).
    commandExecution: null,
    skillSelection: { enabledIds: [], disabledIds: [] },
    knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
    messages: [],
    agentMessages: [],
    hotLongTermContent: '',
  }
}

async function findProject(projectId: string): Promise<Project> {
  const project = (await loadProjects()).find((item) => item.id === projectId)
  if (!project) throw new Error('Project not found')
  return project
}

function findConversation(project: Project, conversationId: string): Conversation {
  const conversation = project.conversations.find((item) => item.id === conversationId)
  if (!conversation) throw new Error('Conversation not found')
  return conversation
}

export async function getProjects(): Promise<Project[]> {
  await awaitPendingWrites()
  const loaded = await loadProjects()
  for (const project of loaded) for (const conversation of project.conversations) await hydrateConversationHistory(project.id, conversation)
  return loaded
}

/**
 * Returns the in-memory workspace without waiting for queued disk writes.
 * Callers must use this only when they explicitly accept a live snapshot.
 */
export async function getProjectsLive(): Promise<Project[]> {
  const loaded = await loadProjects()
  for (const project of loaded) for (const conversation of project.conversations) await hydrateConversationHistory(project.id, conversation)
  return loaded
}

export async function getProject(projectId: string, conversationId?: string): Promise<Project> {
  await awaitPendingWrites()
  return getProjectLive(projectId, conversationId)
}

/**
 * Returns a project from the live in-memory workspace.
 * This is intentionally separate from getProject(), whose contract includes
 * waiting for durable writes to settle.
 */
export async function getProjectLive(projectId: string, conversationId?: string): Promise<Project> {
  const project = await findProject(projectId)
  for (const conversation of project.conversations) {
    if (!conversationId || conversation.id === conversationId) await hydrateConversationHistory(projectId, conversation)
  }
  return project
}

export function createProject(name: string, defaultModelConfigId: string | null = null): Promise<Project> {
  return serializeWrite('manifest', async () => {
    const normalizedName = name.trim()
    if (!normalizedName) throw new Error('Enter a project name')
    const project: Project = {
      id: randomUUID(),
      name: normalizedName,
      createdAt: new Date().toISOString(),
      archived: false,
      defaultModelConfigId,
      contextConfigOverride: null,
      // null = inherit the built-in matrix defaults plus the global review.
      commandExecutionDefault: null,
      // null = inherit the global agent-limits default.
      agentLimitsDefault: null,
      skillSelection: { enabledIds: [], disabledIds: [] },
      knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
      folders: [],
      pythonEnvironmentFolderId: null,
      conversations: [createConversationRecord(1)],
    }
    const currentProjects = await loadProjects()
    currentProjects.push(project)
    await persistConversation(project.id, project.conversations[0])
    await persistProjectMetadata(project)
    await persistManifest(currentProjects)
    return project
  })
}

export function renameProject(projectId: string, name: string): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const normalizedName = name.trim()
    if (!normalizedName) throw new Error('Enter a project name')
    const project = await findProject(projectId)
    project.name = normalizedName
    await persistProjectMetadata(project)
    return project
  })
}

export function addProjectFolder(projectId: string, folderPath: string): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const project = await findProject(projectId)
    const exists = project.folders.some((current) => current.path.toLowerCase() === folderPath.toLowerCase())
    if (!exists) {
      const folder = { id: randomUUID(), path: folderPath }
      project.folders.push(folder)
      project.pythonEnvironmentFolderId ??= folder.id
      await persistProjectMetadata(project)
    }
    return project
  })
}

export function setProjectModelConfig(projectId: string, modelConfigId: string | null): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const project = await findProject(projectId)
    project.defaultModelConfigId = modelConfigId
    await persistProjectMetadata(project)
    return project
  })
}

export function setProjectContextConfig(projectId: string, contextConfig: ContextManagementConfig | null): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const project = await findProject(projectId)
    project.contextConfigOverride = validateOverride(contextConfig)
    await persistProjectMetadata(project)
    return project
  })
}

export function setProjectSkillSelection(projectId: string, selection: ResourceSelectionOverride): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const project = await findProject(projectId)
    project.skillSelection = sanitizeResourceSelection(selection)
    await persistProjectMetadata(project)
    return project
  })
}

export function setProjectKnowledgeBaseSelection(projectId: string, selection: ResourceSelectionOverride): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const project = await findProject(projectId)
    project.knowledgeBaseSelection = sanitizeResourceSelection(selection)
    await persistProjectMetadata(project)
    return project
  })
}

export function setProjectArchived(projectId: string, archived: boolean): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const project = await findProject(projectId)
    project.archived = archived
    await persistProjectMetadata(project)
    return project
  })
}

export function createConversation(projectId: string): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const project = await findProject(projectId)
    const conversation = createConversationRecord(project.conversations.length + 1)
    project.conversations.push(conversation)
    await persistConversation(project.id, conversation)
    await persistProjectMetadata(project)
    return project
  })
}

export function renameConversation(projectId: string, conversationId: string, title: string): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const normalizedTitle = title.trim()
    if (!normalizedTitle) throw new Error('Enter a conversation name')
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    conversation.title = normalizedTitle
    conversation.titleCustomized = true
    await persistConversation(projectId, conversation)
    return project
  })
}

export function setConversationModelConfig(projectId: string, conversationId: string, modelConfigId: string | null): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    // Remember the current context config for the outgoing model.
    if (conversation.modelConfigId && conversation.contextConfigOverride) {
      conversation.perModelContextConfigs = {
        ...conversation.perModelContextConfigs,
        [conversation.modelConfigId]: conversation.contextConfigOverride,
      }
    }
    conversation.modelConfigId = modelConfigId
    // Restore the remembered config for the incoming model when present.
    conversation.contextConfigOverride = modelConfigId
      ? conversation.perModelContextConfigs?.[modelConfigId] ?? conversation.contextConfigOverride
      : conversation.contextConfigOverride
    await persistConversation(projectId, conversation)
    return project
  })
}

export function setConversationContextConfig(projectId: string, conversationId: string, contextConfig: ContextManagementConfig | null): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    conversation.contextConfigOverride = validateOverride(contextConfig)
    await persistConversation(projectId, conversation)
    return project
  })
}

export function setConversationSkillSelection(
  projectId: string,
  conversationId: string,
  selection: ResourceSelectionOverride,
): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    conversation.skillSelection = sanitizeResourceSelection(selection)
    await persistConversation(projectId, conversation)
    return project
  })
}

export function setConversationKnowledgeBaseSelection(
  projectId: string,
  conversationId: string,
  selection: ResourceSelectionOverride,
): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    conversation.knowledgeBaseSelection = sanitizeResourceSelection(selection)
    await persistConversation(projectId, conversation)
    return project
  })
}

export function setConversationArchived(projectId: string, conversationId: string, archived: boolean): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    conversation.archived = archived
    await persistConversation(projectId, conversation)
    return project
  })
}

/** Marks a conversation as read up to a given message id and persists it. */
export function setConversationReadState(projectId: string, conversationId: string, lastReadMessageId: string | null, lastReadAt: number | null): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    const state = historyStates.get(conversationPath(projectId, conversationId))
    const messages = state && !state.loaded ? state.index.messages : conversation.messages
    const next = messages.findIndex((message) => message.id === lastReadMessageId)
    const previous = messages.findIndex((message) => message.id === conversation.lastReadMessageId)
    // Delayed observers must never rewind the durable read cursor.
    if (next < 0 || next <= previous) return project
    conversation.lastReadMessageId = messages[next].id
    conversation.lastReadAt = Math.max(conversation.lastReadAt ?? 0, lastReadAt ?? Date.now())
    await persistConversation(projectId, conversation)
    return project
  })
}

export function setConversationAgentLimits(projectId: string, conversationId: string, agentLimits: AgentLimitsConfig | null): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const normalized = agentLimits === null
      ? null
      : normalizeAgentLimitsConfig(agentLimits)
    if (normalized !== null && !isValidAgentLimitsConfig(normalized)) throw new Error('Enter valid Agent limits')
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    conversation.agentLimits = normalized
    await persistConversation(projectId, conversation)
    return project
  })
}

export function setProjectAgentLimitsDefault(projectId: string, agentLimits: AgentLimitsConfig | null): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const normalized = agentLimits === null
      ? null
      : normalizeAgentLimitsConfig(agentLimits)
    if (normalized !== null && !isValidAgentLimitsConfig(normalized)) throw new Error('Enter valid Agent limits')
    const project = await findProject(projectId)
    project.agentLimitsDefault = normalized
    await persistProjectMetadata(project)
    return project
  })
}

export function setConversationCommandExecution(projectId: string, conversationId: string, commandExecution: CommandExecutionConfig | null): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const normalized = commandExecution === null
      ? null
      : normalizeCommandExecutionConfig(commandExecution)
    if (normalized !== null && !isValidCommandExecutionConfig(normalized)) throw new Error('Enter valid command execution settings')
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    conversation.commandExecution = normalized
    await persistConversation(projectId, conversation)
    return project
  })
}

/** Unlocks a hidden toolset for the conversation (idempotent) and persists it. */
export function unlockConversationToolset(projectId: string, conversationId: string, keyword: string): Promise<Project> {
  const normalized = keyword.trim().toLowerCase()
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    if (!normalized) throw new Error('Toolset keyword is required')
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    if (!(conversation.unlockedToolsets ?? []).includes(normalized)) {
      conversation.unlockedToolsets = [...(conversation.unlockedToolsets ?? []), normalized]
      await persistConversation(projectId, conversation)
    }
    return project
  })
}

export function setProjectCommandExecutionDefault(projectId: string, commandExecution: CommandExecutionConfig | null): Promise<Project> {
  return serializeWrite(projectWriteScope(projectId), async () => {
    const normalized = commandExecution === null
      ? null
      : normalizeCommandExecutionConfig(commandExecution)
    if (normalized !== null && !isValidCommandExecutionConfig(normalized)) throw new Error('Enter valid command execution settings')
    const project = await findProject(projectId)
    project.commandExecutionDefault = normalized
    await persistProjectMetadata(project)
    return project
  })
}

/**
 * Appends a message to the live workspace immediately and schedules its durable
 * write on the same conversation queue. The returned project is safe to publish
 * before image/file persistence completes.
 */
export async function addMessageImmediately(
  projectId: string,
  conversationId: string,
  role: ChatMessage['role'],
  content: string,
  blocks?: AssistantMessageBlock[],
  compression?: ContextCompressionNotice,
  modelConfig?: ModelConfigSnapshot,
  contextConfig?: ContextManagementConfig,
  turn?: ConversationTurnRecord,
  images?: ImageAttachment[],
  attachments?: MediaAttachment[],
  messageId?: string,
  createdAt?: string,
  modelRequest?: ChatMessage['modelRequest'],
): Promise<Project> {
  const project = await findProject(projectId)
  const conversation = findConversation(project, conversationId)
  await hydrateConversationHistory(projectId, conversation)
  const message = {
    id: messageId ?? randomUUID(),
    createdAt: createdAt ?? new Date().toISOString(),
    role,
    content,
    images,
    attachments,
    blocks,
    compression,
    modelRequest,
    modelConfig,
    contextConfig,
    turn,
  }
  conversation.messages.push(message)
  if (role === 'user' || (!compression && !modelRequest)) recordConversationActivity(conversation)
  if (role === 'user' && conversation.messages.length === 1 && !conversation.titleCustomized) {
    const title = content || images?.[0]?.name || attachments?.[0]?.name || 'Attachment request'
    conversation.title = title.length > 36 ? `${title.slice(0, 36)}…` : title
  }

  void serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    // Yield once so the caller can publish the in-memory snapshot first.
    await new Promise<void>((resolve) => setImmediate(resolve))
    await persistImageAttachments(projectId, conversationId, message.images)
    await persistMediaAttachments(projectId, conversationId, message.attachments)
    await persistConversation(projectId, conversation)
  }).catch((error) => {
    log.error('workspace.message.persist.failed', {
      projectId,
      conversationId,
      messageId: message.id,
      error,
    })
  })

  return project
}

export function addMessage(
  projectId: string,
  conversationId: string,
  role: ChatMessage['role'],
  content: string,
  blocks?: AssistantMessageBlock[],
  compression?: ContextCompressionNotice,
  modelConfig?: ModelConfigSnapshot,
  contextConfig?: ContextManagementConfig,
  turn?: ConversationTurnRecord,
  images?: ImageAttachment[],
  attachments?: MediaAttachment[],
  messageId?: string,
  createdAt?: string,
  modelRequest?: ChatMessage['modelRequest'],
): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    await hydrateConversationHistory(projectId, conversation)
    await persistImageAttachments(projectId, conversationId, images)
    await persistMediaAttachments(projectId, conversationId, attachments)
    conversation.messages.push({
      id: messageId ?? randomUUID(),
      createdAt: createdAt ?? new Date().toISOString(),
      role,
      content,
      images,
      attachments,
      blocks,
      compression,
      modelRequest,
      modelConfig,
      contextConfig,
      turn,
    })
    if (role === 'user' || (!compression && !modelRequest)) recordConversationActivity(conversation)
    if (role === 'user' && conversation.messages.length === 1 && !conversation.titleCustomized) {
      const title = content || images?.[0]?.name || attachments?.[0]?.name || 'Attachment request'
      conversation.title = title.length > 36 ? `${title.slice(0, 36)}…` : title
    }
    await persistConversation(projectId, conversation)
    return project
  })
}

export function addModelRequestEvent(
  projectId: string,
  conversationId: string,
  event: NonNullable<ChatMessage['modelRequest']>,
): Promise<Project> {
  return addMessage(projectId, conversationId, 'assistant', '', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, event)
}

export function updateConversationTurn(projectId: string, conversationId: string, messageId: string, turn: ConversationTurnRecord): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    await hydrateConversationHistory(projectId, conversation)
    const message = conversation.messages.find((item) => item.id === messageId)
    if (!message) throw new Error('Conversation message not found')
    if (message.turn?.result === 'processing' && turn.result !== 'processing') {
      const endedAt = typeof turn.endedAt === 'number' && Number.isFinite(turn.endedAt) && Math.abs(turn.endedAt) <= 8.64e15
        ? new Date(turn.endedAt).toISOString() : new Date().toISOString()
      recordConversationActivity(conversation, endedAt)
    }
    message.turn = turn
    await persistConversation(projectId, conversation)
    return project
  })
}

export function updateConversationHotLongTermContent(
  projectId: string,
  conversationId: string,
  content: string,
): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    await persistConversation(projectId, { ...conversation, hotLongTermContent: content })
    conversation.hotLongTermContent = content
    return project
  })
}

export function saveConversationContext(
  projectId: string,
  conversationId: string,
  agentMessages: Conversation['agentMessages'],
  context: Conversation['context'],
  lastUsedModelId?: string,
): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    await hydrateConversationHistory(projectId, conversation)
    for (const message of agentMessages) {
      await persistImageAttachments(projectId, conversationId, message.images)
      await persistMediaAttachments(projectId, conversationId, message.attachments)
    }
    conversation.agentMessages = agentMessages
    conversation.context = context
    if (lastUsedModelId !== undefined) conversation.lastUsedModelId = lastUsedModelId
    await persistConversation(projectId, conversation)
    return project
  })
}

export function updateConversationAgentMessages(
  projectId: string,
  conversationId: string,
  update: (messages: Conversation['agentMessages']) => Conversation['agentMessages'],
): Promise<Project> {
  return serializeWrite(conversationWriteScope(projectId, conversationId), async () => {
    const project = await findProject(projectId)
    const conversation = findConversation(project, conversationId)
    await hydrateConversationHistory(projectId, conversation)
    conversation.agentMessages = update(conversation.agentMessages)
    await persistConversation(projectId, conversation)
    return project
  })
}


/** Model changes and all dependent metadata share one recoverable commit. History files are never rewritten. */
export async function saveModelConfiguration(config: AppConfig, replacements: ModelReferenceReplacements = {}): Promise<AppConfig> {
  userDataPath()
  const previous = modelUpdateBarrier
  const pending = [...writeQueues.values()]
  let release!: () => void
  modelUpdateBarrier = new Promise<void>(resolve => { release = resolve })
  try {
    await previous
    await Promise.all(pending)
    await recoverModelReferenceUpdate()
    const current = await loadProjects()
    const oldConfig = await readConfig()
    if (oldConfig.models.length > 0 && config.models.length === 0) throw new Error('MODEL_LAST_REQUIRED')
    const repaired = reconcileModelReferences(config, current, replacements, true, oldConfig)
    const normalized = normalizeConfig(repaired.config)
    const files: Array<{ path: string; content: string }> = []
    const commits: Array<() => void> = []
    const stage = async (path: string, before: object, after: object, apply: () => void) => {
      if (JSON.stringify(before) === JSON.stringify(after)) return
      // Merge only reference metadata into the original shard; paged messages, indexes and snapshots remain byte-for-byte data-equivalent.
      const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
      const content = JSON.stringify({ ...stored, ...after })
      files.push({ path, content })
      commits.push(apply)
    }
    const projectFields = (project: Project) => ({
      defaultModelConfigId: project.defaultModelConfigId,
      contextConfigOverride: project.contextConfigOverride,
      commandExecutionDefault: project.commandExecutionDefault,
    })
    const conversationFields = (conversation: Conversation) => ({
      modelConfigId: conversation.modelConfigId,
      contextConfigOverride: conversation.contextConfigOverride,
      commandExecution: conversation.commandExecution,
      lastUsedModelId: conversation.lastUsedModelId,
      perModelContextConfigs: conversation.perModelContextConfigs,
    })
    for (let i = 0; i < current.length; i++) {
      const before = current[i]!
      const after = repaired.projects[i]!
      const fields = projectFields(after)
      await stage(projectPath(before.id), projectFields(before), fields, () => Object.assign(before, fields))
      for (let j = 0; j < before.conversations.length; j++) {
        const conversation = before.conversations[j]!
        const next = conversationFields(after.conversations[j]!)
        await stage(conversationPath(before.id, conversation.id), conversationFields(conversation), next, () => Object.assign(conversation, next))
      }
    }
    // Credentials are serialized with the existing safeStorage policy before they enter the recovery journal.
    files.push({ path: getConfigPath(), content: serializeConfig(normalized) })
    await writeModelReferenceUpdate(files)
    for (const commit of commits) commit()
    return normalized
  } finally {
    release()
  }
}
